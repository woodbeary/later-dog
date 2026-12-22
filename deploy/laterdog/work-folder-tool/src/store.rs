use crate::batch;
use crate::json::{self, Json, Obj};
use crate::shared::*;
use crate::util::*;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

const PUBLISH_PAGES: usize = 8;
const PAGE_WRITES: usize = 8;
const RATE_LIMITED_TRIES: u32 = 8;
const RATE_LIMITED_WAIT_MS: f64 = 65_000.0;
const RATE_LIMITED_DEFAULT_MS: f64 = 30_000.0;

#[derive(Clone)]
pub enum Prim {
    Undef,
    Null,
    Bool(bool),
    Num(f64),
    Str(String),
    Other,
}

impl Prim {
    pub fn of(v: Option<Json>) -> Prim {
        match v {
            None => Prim::Undef,
            Some(Json::Null) => Prim::Null,
            Some(Json::Bool(b)) => Prim::Bool(b),
            Some(Json::Num(n)) => Prim::Num(n),
            Some(Json::Str(s)) => Prim::Str(s),
            Some(_) => Prim::Other,
        }
    }
    pub fn same(&self, other: &Prim) -> bool {
        match (self, other) {
            (Prim::Undef, Prim::Undef) | (Prim::Null, Prim::Null) => true,
            (Prim::Bool(a), Prim::Bool(b)) => a == b,
            (Prim::Num(a), Prim::Num(b)) => a == b,
            (Prim::Str(a), Prim::Str(b)) => a == b,
            _ => false,
        }
    }
    pub fn truthy(&self) -> bool {
        match self {
            Prim::Undef | Prim::Null => false,
            Prim::Bool(b) => *b,
            Prim::Num(n) => *n != 0.0 && !n.is_nan(),
            Prim::Str(s) => !s.is_empty(),
            Prim::Other => true,
        }
    }
    pub fn concat(&self) -> String {
        match self {
            Prim::Undef => "undefined".into(),
            Prim::Null => "null".into(),
            Prim::Bool(b) => b.to_string(),
            Prim::Num(n) => json::number(*n),
            Prim::Str(s) => s.clone(),
            Prim::Other => "[object Object]".into(),
        }
    }
    pub fn number(&self) -> f64 {
        match self {
            Prim::Undef | Prim::Other => f64::NAN,
            Prim::Null => 0.0,
            Prim::Bool(b) => *b as u8 as f64,
            Prim::Num(n) => *n,
            Prim::Str(s) => Json::Str(s.clone()).to_number(),
        }
    }
}

#[derive(Clone)]
pub struct Grant {
    pub json: String,
    pub base: Prim,
    pub guest: Prim,
    pub access: Prim,
    pub refresh: Prim,
    pub expires: f64,
}

impl Grant {
    pub fn from(o: &Obj) -> Grant {
        Grant {
            json: json::stringify(&Json::Obj(o.clone())),
            base: Prim::of(field(o, "baseUrl")),
            guest: Prim::of(field(o, "guestId")),
            access: Prim::of(field(o, "accessToken")),
            refresh: Prim::of(field(o, "refreshToken")),
            expires: Prim::of(field(o, "expiresAt")).number(),
        }
    }
}

pub type Renewed = Box<dyn Fn(&str) -> R<()> + Send + Sync>;

pub struct Reply {
    pub status: u16,
    pub retry_after: Option<String>,
    pub body: Vec<u8>,
}

impl Reply {
    pub fn ok(&self) -> bool {
        (200..300).contains(&self.status)
    }
}

pub struct Net {
    agent: ureq::Agent,
    base: String,
    grant: Mutex<Grant>,
    renewing: Mutex<u64>,
    generation: Mutex<u64>,
    renewed: Renewed,
    pub progress: Arc<Progress>,
    route_missing: AtomicBool,
    batch_off: AtomicBool,
    pub cache: Mutex<HashMap<String, String>>,
}

fn timeout_message() -> Fail {
    failure("The operation was aborted due to timeout")
}

fn check_origin(base: &str) -> R<()> {
    let url = url::Url::parse(base).map_err(|_| failure("Invalid URL"))?;
    let host = url.host_str().unwrap_or("");
    let local = url.scheme() == "http" && ["localhost", "127.0.0.1", "[::1]"].contains(&host);
    let path_ok = {
        let p = url.path();
        let rest = p.strip_prefix("/api/work-folders/v1/");
        match rest {
            Some(r) => {
                let parts: Vec<&str> = r.split('/').collect();
                parts.len() == 2 && parts.iter().all(|s| !s.is_empty() && s.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-'))
            }
            None => false,
        }
    };
    if (url.scheme() != "https" && !local)
        || url.query().is_some_and(|q| !q.is_empty())
        || url.fragment().is_some_and(|f| !f.is_empty())
        || !url.username().is_empty()
        || url.password().is_some_and(|p| !p.is_empty())
        || !path_ok
    {
        return fail("Invalid working folder capability origin");
    }
    Ok(())
}

impl Net {
    pub fn new(grant: Grant, renewed: Renewed, progress: Arc<Progress>) -> R<Arc<Net>> {
        let base = grant.base.concat();
        check_origin(&base)?;
        let config = ureq::Agent::config_builder()
            .http_status_as_error(false)
            .max_redirects(0)
            .max_redirects_will_error(false)
            .timeout_global(Some(Duration::from_secs(60)))
            .build();
        Ok(Arc::new(Net {
            agent: config.into(),
            base,
            grant: Mutex::new(grant),
            renewing: Mutex::new(0),
            generation: Mutex::new(0),
            renewed,
            progress,
            route_missing: AtomicBool::new(false),
            batch_off: AtomicBool::new(false),
            cache: Mutex::new(HashMap::new()),
        }))
    }

    pub fn grant(&self) -> Grant {
        self.grant.lock().unwrap().clone()
    }

    fn fetch(&self, url: &str, method: &str, bearer: &str, body: Option<(&[u8], &str)>) -> R<Reply> {
        let auth = format!("Bearer {bearer}");
        let result = match method {
            "GET" => self.agent.get(url).header("authorization", &auth).call(),
            "HEAD" => self.agent.head(url).header("authorization", &auth).call(),
            "PUT" | "POST" => {
                let req = if method == "PUT" { self.agent.put(url) } else { self.agent.post(url) };
                let req = req.header("authorization", &auth);
                match body {
                    Some((bytes, kind)) if !kind.is_empty() => req.header("content-type", kind).send(bytes),
                    Some((bytes, _)) => req.send(bytes),
                    None => req.send_empty(),
                }
            }
            _ => unreachable!(),
        };
        let mut response = match result {
            Ok(r) => r,
            Err(ureq::Error::Timeout(_)) => return Err(timeout_message()),
            Err(_) => return fail("fetch failed"),
        };
        let status = response.status().as_u16();
        if (300..400).contains(&status) {
            return fail("fetch failed");
        }
        let retry_after = response.headers().get("retry-after").and_then(|v| v.to_str().ok()).map(|s| s.to_string());
        let body = if method == "HEAD" {
            Vec::new()
        } else {
            match response.body_mut().with_config().limit(256 * 1024 * 1024).read_to_vec() {
                Ok(b) => b,
                Err(ureq::Error::Timeout(_)) => return Err(timeout_message()),
                Err(_) => return fail("fetch failed"),
            }
        };
        Ok(Reply { status, retry_after, body })
    }

    fn renew(&self, seen: u64) -> R<()> {
        let _guard = self.renewing.lock().unwrap();
        if *self.generation.lock().unwrap() != seen {
            return Ok(());
        }
        let prior = self.grant();
        let reply = self.fetch(&(prior.base.concat() + "/refresh"), "POST", &prior.refresh.concat(), None)?;
        if !reply.ok() {
            return fail(format!("Working folder access renewal returned {}", reply.status));
        }
        let parsed = json::parse(&String::from_utf8_lossy(&reply.body)).map_err(failure)?;
        let next = match parsed.as_obj() {
            Some(o) => Grant::from(o),
            None => return fail("Working folder access renewal changed its assignment"),
        };
        if !next.base.same(&prior.base) || !next.guest.same(&prior.guest) || !next.access.truthy() || !next.refresh.truthy() || !(next.expires > now_ms()) {
            return fail("Working folder access renewal changed its assignment");
        }
        (self.renewed)(&next.json)?;
        *self.grant.lock().unwrap() = next;
        *self.generation.lock().unwrap() += 1;
        Ok(())
    }

    pub fn request(&self, path: &str, method: &str, body: Option<(&[u8], &str)>) -> R<Reply> {
        let mut attempt: u32 = 0;
        loop {
            self.progress.tick();
            let (expires, seen) = (self.grant().expires, *self.generation.lock().unwrap());
            if expires < now_ms() + 30_000.0 {
                self.renew(seen)?;
            }
            let grant = self.grant();
            let seen = *self.generation.lock().unwrap();
            let response = match self.fetch(&(self.base.clone() + path), method, &grant.access.concat(), body) {
                Ok(r) => Some(r),
                Err(e) => {
                    if attempt >= 2 {
                        return Err(e);
                    }
                    None
                }
            };
            if let Some(r) = &response {
                if r.status == 401 && attempt == 0 {
                    self.renew(seen)?;
                    attempt += 1;
                    continue;
                }
                if r.status == 429 && attempt < RATE_LIMITED_TRIES {
                    let after = r.retry_after.as_deref().map(|s| Json::Str(s.to_string()).to_number()).unwrap_or(0.0);
                    let wait = if after > 0.0 { (after * 1000.0).min(RATE_LIMITED_WAIT_MS) } else { RATE_LIMITED_DEFAULT_MS };
                    let mut waited = 0.0;
                    while waited < wait {
                        self.progress.tick();
                        sleep_ms((wait - waited).min(5_000.0));
                        waited += 5_000.0;
                    }
                    attempt += 1;
                    continue;
                }
                if (r.status < 500 && r.status != 429) || attempt >= 2 {
                    return Ok(response.unwrap());
                }
            }
            sleep_ms(250.0 * (attempt as f64 + 1.0));
            attempt += 1;
        }
    }

    pub fn read(&self, kind: &str, hash: &str) -> R<Vec<u8>> {
        if !valid_hash(hash) {
            return fail("Invalid working folder object identity");
        }
        let r = self.request(&format!("/{kind}/{hash}"), "GET", None)?;
        if !r.ok() {
            return fail(format!("Reading a working folder object returned {}", r.status));
        }
        if r.body.len() > BLOB_BYTES || sha256_hex(&r.body) != hash {
            return fail("Working folder object checksum mismatch");
        }
        Ok(r.body)
    }

    pub fn put(&self, kind: &str, bytes: &[u8]) -> R<String> {
        let hash = sha256_hex(bytes);
        let present = self.request(&format!("/{kind}/{hash}"), "HEAD", None)?;
        if present.ok() {
            return Ok(hash);
        }
        if present.status != 404 {
            return fail(format!("Checking working folder content returned {}", present.status));
        }
        let r = self.request(&format!("/{kind}/{hash}"), "PUT", Some((bytes, "application/octet-stream")))?;
        if !r.ok() {
            return fail(format!("Writing a working folder object returned {}", r.status));
        }
        Ok(hash)
    }

    pub fn page_text(&self, hash: &str) -> R<String> {
        if let Some(t) = self.cache.lock().unwrap().get(hash) {
            return Ok(t.clone());
        }
        let text = page_of(&self.read("manifests", hash)?)?;
        self.cache.lock().unwrap().insert(hash.to_string(), text.clone());
        Ok(text)
    }

    pub fn warm_pages(&self, hashes: &[String]) {
        let wanted: Vec<String> = {
            let cache = self.cache.lock().unwrap();
            hashes.iter().filter(|h| valid_hash(h) && !cache.contains_key(*h)).cloned().collect()
        };
        if wanted.len() < 2 {
            return;
        }
        for (hash, bytes) in batch::get_batch(self, "manifests", &wanted) {
            if let Ok(text) = page_of(&bytes) {
                self.cache.lock().unwrap().insert(hash, text);
            }
        }
    }

    pub fn chunk_leaves(&self, hash: &str, depth: usize, each: &mut dyn FnMut(&str) -> R<()>) -> R<()> {
        let text = self.page_text(hash)?;
        if depth > 64 {
            return fail("Working folder manifest nesting is invalid");
        }
        let page = json::parse(&text).map_err(failure)?;
        let o = page.as_obj().cloned();
        let get = |k: &str| o.as_ref().and_then(|o| o.borrow().get(k));
        let kind = get("kind").and_then(|v| v.as_str().map(|s| s.to_string()));
        let list = |k: &str| get(k).and_then(|v| v.as_arr().cloned());
        let all_hashes = |items: &std::rc::Rc<Vec<Json>>| items.iter().all(|h| matches!(h, Json::Str(s) if valid_hash(s)));
        if kind.as_deref() == Some("pages") && get("of").and_then(|v| v.as_str().map(|s| s == "chunks")).unwrap_or(false) {
            if let Some(children) = list("children") {
                if !children.is_empty() && children.len() <= PAGE_SIZE && all_hashes(&children) {
                    let ids: Vec<String> = children.iter().map(|c| c.as_str().unwrap().to_string()).collect();
                    drop(children);
                    for id in ids {
                        self.chunk_leaves(&id, depth + 1, each)?;
                    }
                    return Ok(());
                }
            }
        }
        if kind.as_deref() == Some("chunks") {
            if let Some(hashes) = list("hashes") {
                if hashes.len() <= PAGE_SIZE && all_hashes(&hashes) {
                    let ids: Vec<String> = hashes.iter().map(|c| c.as_str().unwrap().to_string()).collect();
                    for id in ids {
                        each(&id)?;
                    }
                    return Ok(());
                }
            }
        }
        fail("Working folder manifest page has an unexpected shape")
    }

    pub fn put_pages(&self, pages: Vec<(String, String)>) -> R<()> {
        let fresh: Vec<(String, String)> = {
            let mut cache = self.cache.lock().unwrap();
            let mut out = Vec::new();
            for (hash, text) in pages {
                if cache.contains_key(&hash) {
                    continue;
                }
                cache.insert(hash.clone(), text.clone());
                out.push((hash, text));
            }
            out
        };
        if fresh.is_empty() {
            return Ok(());
        }
        let next = Mutex::new(0usize);
        let failed: Mutex<Option<Fail>> = Mutex::new(None);
        std::thread::scope(|scope| {
            for _ in 0..PAGE_WRITES.min(fresh.len()) {
                scope.spawn(|| loop {
                    if failed.lock().unwrap().is_some() {
                        return;
                    }
                    let i = {
                        let mut n = next.lock().unwrap();
                        if *n >= fresh.len() {
                            return;
                        }
                        *n += 1;
                        *n - 1
                    };
                    let (hash, text) = &fresh[i];
                    if let Err(e) = self.put("manifests", text.as_bytes()) {
                        self.cache.lock().unwrap().remove(hash);
                        *failed.lock().unwrap() = Some(e);
                    }
                });
            }
        });
        match failed.into_inner().unwrap() {
            Some(e) => Err(e),
            None => Ok(()),
        }
    }

    pub fn chunk_pages(&self, hashes: &[String]) -> R<String> {
        let (root, levels) = chunk_page_texts(hashes);
        for level in levels {
            self.put_pages(level)?;
        }
        Ok(root)
    }

    pub fn batch_off(&self) -> bool {
        self.batch_off.load(Ordering::SeqCst)
    }
    pub fn set_batch_off(&self) {
        self.batch_off.store(true, Ordering::SeqCst);
    }
    pub fn route_missing(&self) -> bool {
        self.route_missing.load(Ordering::SeqCst)
    }
    pub fn set_route_missing(&self) {
        self.route_missing.store(true, Ordering::SeqCst);
    }
}

fn page_of(bytes: &[u8]) -> R<String> {
    let text = String::from_utf8_lossy(bytes).into_owned();
    let page = json::parse(&text).map_err(failure)?;
    let v1 = page.as_obj().is_some_and(|o| matches!(o.borrow().get("v"), Some(Json::Num(n)) if n == 1.0));
    if !v1 {
        return fail("Invalid working folder object version");
    }
    Ok(text)
}

pub fn chunk_page_texts(hashes: &[String]) -> (String, Vec<Vec<(String, String)>>) {
    let mut levels: Vec<Vec<(String, String)>> = Vec::new();
    let root = manifest_pages(
        &Items::Chunks(hashes),
        &mut |depth: usize, text: String| {
            let hash = sha256_hex(text.as_bytes());
            while levels.len() <= depth {
                levels.push(Vec::new());
            }
            levels[depth].push((hash.clone(), text));
            hash
        },
    );
    (root, levels)
}

pub enum Items<'a> {
    Chunks(&'a [String]),
    Entries(&'a [String]),
}

pub fn manifest_pages(items: &Items, put: &mut dyn FnMut(usize, String) -> String) -> String {
    let (of, len) = match items {
        Items::Chunks(h) => ("chunks", h.len()),
        Items::Entries(e) => ("entries", e.len()),
    };
    let mut pending: Vec<String> = Vec::new();
    let mut n = 0;
    while n < len.max(1) {
        let end = (n + PAGE_SIZE).min(len);
        let text = match items {
            Items::Chunks(h) => {
                let mut s = String::from("{\"v\":1,\"kind\":\"chunks\",\"hashes\":[");
                for (i, x) in h[n.min(len)..end].iter().enumerate() {
                    if i > 0 {
                        s.push(',');
                    }
                    json::quote(&mut s, x);
                }
                s.push_str("]}");
                s
            }
            Items::Entries(e) => {
                let mut s = String::from("{\"v\":1,\"kind\":\"entries\",\"entries\":[");
                for (i, x) in e[n.min(len)..end].iter().enumerate() {
                    if i > 0 {
                        s.push(',');
                    }
                    s.push_str(x);
                }
                s.push_str("]}");
                s
            }
        };
        pending.push(put(0, text));
        n += PAGE_SIZE;
    }
    let mut level = 0;
    while pending.len() > 1 {
        level += 1;
        let mut upper = Vec::new();
        for group in pending.chunks(PAGE_SIZE) {
            let mut s = format!("{{\"v\":1,\"kind\":\"pages\",\"of\":\"{of}\",\"children\":[");
            for (i, x) in group.iter().enumerate() {
                if i > 0 {
                    s.push(',');
                }
                json::quote(&mut s, x);
            }
            s.push_str("]}");
            upper.push(put(level, s));
        }
        pending = upper;
    }
    pending.into_iter().next().unwrap()
}

pub fn root_text(mode: f64, mtime: Option<f64>, entries: &str) -> String {
    let mut s = format!("{{\"v\":1,\"kind\":\"root\",\"mode\":{}", json::number(mode));
    if let Some(m) = mtime {
        s.push_str(&format!(",\"mtimeMs\":{}", json::number(m)));
    }
    s.push_str(",\"entries\":");
    json::quote(&mut s, entries);
    s.push('}');
    s
}

pub struct Head {
    pub revision: Json,
    pub manifest: Option<String>,
    pub state: String,
}

impl Head {
    pub fn revision_text(&self) -> String {
        json::stringify(&self.revision)
    }
}

pub struct Store {
    pub net: Arc<Net>,
}

fn checked_entry(entry: &Json) -> R<Obj> {
    if let Json::Obj(o) = entry {
        if safe_path_value(&field(o, "path")) {
            let kind = text(o, "kind");
            match kind.as_deref() {
                Some("dir") if valid_mode(&field(o, "mode")) => return Ok(o.clone()),
                Some("link") => {
                    materialized_link(o)?;
                    return Ok(o.clone());
                }
                Some("file") => {
                    let size = field(o, "size");
                    let size_ok = matches!(size, Some(Json::Num(n)) if safe_integer(n) && n >= 0.0);
                    if valid_mode(&field(o, "mode")) && size_ok && valid_hash_value(&field(o, "sha256")) && valid_hash_value(&field(o, "contents")) {
                        return Ok(o.clone());
                    }
                }
                _ => {}
            }
        }
    }
    fail("Invalid working folder manifest entry")
}

impl Store {
    pub fn page(&self, hash: &str) -> R<Json> {
        let text = self.net.page_text(hash)?;
        json::parse(&text).map_err(failure)
    }

    fn entry_leaves(&self, hash: &str, depth: usize, each: &mut dyn FnMut(Obj) -> R<()>) -> R<()> {
        let page = self.page(hash)?;
        if depth > 64 {
            return fail("Working folder manifest nesting is invalid");
        }
        let o = page.as_obj().cloned();
        let get = |k: &str| o.as_ref().and_then(|o| o.borrow().get(k));
        let kind = get("kind").and_then(|v| v.as_str().map(|s| s.to_string()));
        if kind.as_deref() == Some("pages") && get("of").and_then(|v| v.as_str().map(|s| s == "entries")).unwrap_or(false) {
            if let Some(children) = get("children").and_then(|v| v.as_arr().cloned()) {
                if !children.is_empty() && children.len() <= PAGE_SIZE && children.iter().all(|h| matches!(h, Json::Str(s) if valid_hash(s))) {
                    self.net.warm_pages(&children.iter().map(|c| c.as_str().unwrap().to_string()).collect::<Vec<_>>());
                    for c in children.iter() {
                        self.entry_leaves(c.as_str().unwrap(), depth + 1, each)?;
                    }
                    return Ok(());
                }
            }
        }
        if kind.as_deref() == Some("entries") {
            if let Some(entries) = get("entries").and_then(|v| v.as_arr().cloned()) {
                if entries.len() <= PAGE_SIZE {
                    for e in entries.iter() {
                        each(checked_entry(e)?)?;
                    }
                    return Ok(());
                }
            }
        }
        fail("Working folder manifest page has an unexpected shape")
    }

    pub fn tree(&self, manifest: &str) -> R<Tree> {
        let root = self.page(manifest)?;
        let o = root.as_obj().cloned();
        let get = |k: &str| o.as_ref().and_then(|o| o.borrow().get(k));
        let is_root = get("kind").and_then(|v| v.as_str().map(|s| s == "root")).unwrap_or(false);
        if !is_root || !valid_mode(&get("mode")) || !valid_hash_value(&get("entries")) {
            return fail("Invalid working folder root");
        }
        let mut entries: OMap<Obj> = OMap::new();
        let mut previous = String::new();
        let first = get("entries").unwrap();
        self.entry_leaves(first.as_str().unwrap(), 0, &mut |e: Obj| {
            let path = path_of(&e);
            if compare_paths(&previous, &path) != std::cmp::Ordering::Less {
                return fail("Working folder paths are duplicated or unordered");
            }
            if let Some(slash) = path.rfind('/') {
                if !kind_is(entries.get(&path[..slash]), "dir") {
                    return fail("Missing working folder parent directory");
                }
            }
            previous = path.clone();
            entries.set(&path, e);
            Ok(())
        })?;
        Ok(Tree {
            mode: get("mode").unwrap().to_number(),
            mtime: get("mtimeMs").map(|v| v.to_number()),
            entries,
        })
    }

    pub fn head(&self) -> R<Option<Head>> {
        let r = self.net.request("/head", "GET", None)?;
        if r.status == 404 {
            return Ok(None);
        }
        if !r.ok() {
            return fail(format!("Working folder head returned {}", r.status));
        }
        let h = json::parse(&String::from_utf8_lossy(&r.body)).map_err(failure)?;
        let o = match h.as_obj() {
            Some(o) => o.clone(),
            None => return fail("Invalid working folder head"),
        };
        let revision = field(&o, "revision");
        let state = text(&o, "state").unwrap_or_default();
        let manifest = field(&o, "manifest");
        let live = state == "live" && valid_hash_value(&manifest);
        let tomb = state == "tombstone" && matches!(manifest, Some(Json::Null));
        if !revision.as_ref().is_some_and(|r| r.truthy()) || !(live || tomb) {
            return fail("Invalid working folder head");
        }
        Ok(Some(Head {
            revision: revision.unwrap(),
            manifest: manifest.and_then(|m| m.as_str().map(|s| s.to_string())),
            state,
        }))
    }

    pub fn require_empty(&self, head: &Head) -> R<()> {
        if head.state == "tombstone" {
            return Ok(());
        }
        let range = self.net.request(&format!("/ranges/{}", head.manifest.clone().unwrap_or_default()), "GET", None)?;
        if !range.ok() {
            return fail("Could not read the directory before removing it");
        }
        let page = json::parse(&String::from_utf8_lossy(&range.body)).map_err(failure)?;
        let selfv = page.as_obj().and_then(|o| o.borrow().get("self"));
        let s = match selfv.as_ref().and_then(|v| v.as_obj()) {
            Some(s) => s.clone(),
            None => return fail("Cannot read properties of undefined (reading 'of')"),
        };
        let of_root = text(&s, "of").as_deref() == Some("root");
        let zero = matches!(field(&s, "count"), Some(Json::Num(n)) if n == 0.0);
        if !of_root || !zero {
            return coded("Folder contains files", "ENOTEMPTY");
        }
        Ok(())
    }

    pub fn remove_empty(&self, head: &Head) -> R<()> {
        if head.state == "tombstone" {
            return Ok(());
        }
        self.require_empty(head)?;
        let body = format!("{{\"parent\":{},\"manifest\":null}}", head.revision_text());
        let result = self.net.request("/commit", "POST", Some((body.as_bytes(), "application/json")))?;
        if !result.ok() || self.head()?.map(|h| h.state) != Some("tombstone".into()) {
            return coded("Folder changed during removal", "EBUSY");
        }
        Ok(())
    }

    fn entry_texts(tree: &Tree) -> Vec<String> {
        let mut list: Vec<(String, String)> = tree.entries.values().map(|e| (path_of(e), entry_json(e))).collect();
        list.sort_by(|a, b| compare_paths(&a.0, &b.0));
        list.into_iter().map(|(_, t)| t).collect()
    }

    pub fn remember_stored(&self, tree: &Tree, manifest: &str) -> bool {
        let mut found: Vec<(String, String)> = Vec::new();
        let texts = Self::entry_texts(tree);
        let entries = manifest_pages(
            &Items::Entries(&texts),
            &mut |_: usize, text: String| {
                let h = sha256_hex(text.as_bytes());
                found.push((h.clone(), text));
                h
            },
        );
        let root = root_text(tree.mode, tree.mtime, &entries);
        let root_hash = sha256_hex(root.as_bytes());
        found.push((root_hash.clone(), root));
        if root_hash != manifest {
            return false;
        }
        let mut cache = self.net.cache.lock().unwrap();
        for (h, t) in found {
            cache.insert(h, t);
        }
        true
    }

    pub fn publish(&self, tree: &Tree, parent: &Json) -> R<Option<Head>> {
        let texts = Self::entry_texts(tree);
        if !self.net.route_missing() {
            let mut fresh: Vec<(String, String)> = Vec::new();
            let entries = {
                let cache = self.net.cache.lock().unwrap();
                let mut collect = |_: usize, text: String| {
                    let h = sha256_hex(text.as_bytes());
                    if !cache.contains_key(&h) && !fresh.iter().any(|(x, _)| *x == h) {
                        fresh.push((h.clone(), text));
                    }
                    h
                };
                let entries = manifest_pages(&Items::Entries(&texts), &mut collect);
                let root = root_text(tree.mode, tree.mtime, &entries);
                collect(0, root)
            };
            let manifest = entries;
            let mut body = format!("{{\"parent\":{},\"manifest\":", json::stringify(parent));
            json::quote(&mut body, &manifest);
            body.push_str(",\"pages\":[");
            for (i, (h, t)) in fresh.iter().enumerate() {
                if i > 0 {
                    body.push(',');
                }
                body.push_str("{\"sha256\":");
                json::quote(&mut body, h);
                body.push_str(",\"json\":");
                json::quote(&mut body, t);
                body.push('}');
            }
            body.push_str("]}");
            if fresh.len() <= PUBLISH_PAGES && body.len() <= BLOB_BYTES {
                let res = self.net.request("/publish", "POST", Some((body.as_bytes(), "application/json")))?;
                if res.status == 404 {
                    self.net.set_route_missing();
                } else {
                    if res.status != 409 && !res.ok() {
                        return fail(format!("Publishing working folder returned {}", res.status));
                    }
                    {
                        let mut cache = self.net.cache.lock().unwrap();
                        for (h, t) in fresh {
                            cache.insert(h, t);
                        }
                    }
                    if res.status == 409 {
                        return Ok(None);
                    }
                    let parsed = json::parse(&String::from_utf8_lossy(&res.body)).map_err(failure)?;
                    let o = parsed.as_obj().cloned();
                    let head = o.as_ref().map(|o| (field(o, "manifest"), field(o, "revision"), text(o, "state")));
                    return Ok(match head {
                        Some((Some(Json::Str(m)), Some(Json::Str(r)), state)) if m == manifest => Some(Head {
                            revision: Json::Str(r),
                            manifest: Some(m),
                            state: state.unwrap_or_default(),
                        }),
                        _ => None,
                    });
                }
            }
        }
        let mut levels: Vec<Vec<(String, String)>> = Vec::new();
        let entries = manifest_pages(
            &Items::Entries(&texts),
            &mut |depth: usize, text: String| {
                let hash = sha256_hex(text.as_bytes());
                while levels.len() <= depth {
                    levels.push(Vec::new());
                }
                levels[depth].push((hash.clone(), text));
                hash
            },
        );
        for level in levels {
            self.net.put_pages(level)?;
        }
        let root = root_text(tree.mode, tree.mtime, &entries);
        let manifest = sha256_hex(root.as_bytes());
        let cached = self.net.cache.lock().unwrap().contains_key(&manifest);
        if !cached {
            self.net.put("manifests", root.as_bytes())?;
            self.net.cache.lock().unwrap().insert(manifest.clone(), root);
        }
        let mut body = format!("{{\"parent\":{},\"manifest\":", json::stringify(parent));
        json::quote(&mut body, &manifest);
        body.push('}');
        let res = self.net.request("/commit", "POST", Some((body.as_bytes(), "application/json")))?;
        if res.status != 409 && !res.ok() {
            return fail(format!("Publishing working folder returned {}", res.status));
        }
        let head = self.head()?;
        Ok(head.filter(|h| h.manifest.as_deref() == Some(manifest.as_str())))
    }
}
