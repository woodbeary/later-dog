use crate::files::*;
use crate::json::{self, obj, spread, Json, Obj};
use crate::shared::*;
use crate::store::{Grant, Head, Net, Prim, Renewed, Store};
use crate::util::*;
use std::collections::HashSet;
use std::fs;
use std::io::Write;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::sync::Arc;

pub const ENGINE_FOLDER_STATE: &str = "/home/dog/.laterdog-engine/work-folders";

pub fn folder_hash(s: &str) -> String {
    sha256_hex(s.as_bytes())
}

pub fn read_json(path: &str) -> R<Json> {
    json::parse(&read_text(path)?).map_err(failure)
}

pub fn read_obj(path: &str) -> R<Obj> {
    match read_json(path)? {
        Json::Obj(o) => Ok(o),
        _ => fail("Cannot read properties of a non-object"),
    }
}

pub fn write_json(path: &str, text: &str) -> R<()> {
    write_atomic(path, text, 0o600)
}

pub fn guest_folder_dir(path: &str, state: &str) -> R<String> {
    let bad = !is_absolute(path)
        || path != resolve(&[path])
        || ["/", "/data", "/home", "/home/dog"].contains(&path)
        || path.starts_with("/proc/")
        || path.starts_with("/sys/")
        || path.starts_with("/dev/")
        || state == path
        || state.starts_with(&format!("{path}/"))
        || path.starts_with(&format!("{state}/"));
    if bad {
        return fail("Invalid assigned working folder");
    }
    Ok(join2(state, &folder_hash(path)))
}

pub fn kept_aside_name(key: &str) -> String {
    let now = now_ms() as i64;
    let secs = now.div_euclid(1000);
    let ms = now.rem_euclid(1000);
    let days = secs.div_euclid(86400);
    let rem = secs.rem_euclid(86400);
    let (y, m, d) = civil(days);
    format!(
        "{key}.computer-{:04}-{:02}-{:02}T{:02}-{:02}-{:02}-{:03}Z.preserved",
        y,
        m,
        d,
        rem / 3600,
        (rem % 3600) / 60,
        rem % 60,
        ms
    )
}

fn civil(z: i64) -> (i64, i64, i64) {
    let z = z + 719468;
    let era = z.div_euclid(146097);
    let doe = z.rem_euclid(146097);
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (if m <= 2 { y + 1 } else { y }, m, d)
}

pub fn binding_path(b: &Obj) -> String {
    text(b, "path").unwrap_or_default()
}

pub fn binding_grant(b: &Obj) -> R<Obj> {
    match field(b, "grant") {
        Some(Json::Obj(o)) => Ok(o),
        _ => fail("Cannot read properties of undefined (reading 'baseUrl')"),
    }
}

pub fn with_grant(b: &Obj, grant_text: &str) -> String {
    let pairs: Vec<(String, String)> = b.borrow().iter().map(|(k, v)| (k.clone(), json::stringify(v))).collect();
    compose(&pairs, grant_text)
}

fn compose(pairs: &[(String, String)], grant_text: &str) -> String {
    let mut s = String::from("{");
    let mut has = false;
    for (i, (k, v)) in pairs.iter().enumerate() {
        if i > 0 {
            s.push(',');
        }
        json::quote(&mut s, k);
        s.push(':');
        if k == "grant" {
            s.push_str(grant_text);
            has = true;
        } else {
            s.push_str(v);
        }
    }
    if !has {
        if !pairs.is_empty() {
            s.push(',');
        }
        s.push_str("\"grant\":");
        s.push_str(grant_text);
    }
    s.push('}');
    s
}

pub fn renew_writer(identity: &str, b: &Obj) -> Renewed {
    let pairs: Vec<(String, String)> = b.borrow().iter().map(|(k, v)| (k.clone(), json::stringify(v))).collect();
    let identity = identity.to_string();
    Box::new(move |grant: &str| write_json(&identity, &compose(&pairs, grant)))
}

pub fn open_store(b: &Obj, renewed: Renewed, progress: Arc<Progress>) -> R<Store> {
    let grant = binding_grant(b)?;
    Ok(Store { net: Net::new(Grant::from(&grant), renewed, progress)? })
}

fn ensure_real_directory(path: &str) -> R<()> {
    let parent = dirname(path);
    if !exists(&parent) {
        ensure_real_directory(&parent)?;
    }
    if !exists(path) {
        if let Err(e) = mkdir(path, 0o700) {
            if errno_of(&e) != Some("EEXIST") {
                return Err(e);
            }
        }
    }
    if !lstat(path)?.is_dir() || realpath(path)? != path {
        return fail("Working folder route passes through a symbolic link");
    }
    Ok(())
}

pub fn validate_links(tree: &Tree) -> R<()> {
    validate_hardlinks(tree)?;
    for e in tree.entries.values() {
        if text(e, "kind").as_deref() != Some("link") {
            continue;
        }
        let path = path_of(e);
        let mut cwd: Vec<String> = path.split('/').map(|s| s.to_string()).collect();
        cwd.pop();
        let mut todo: std::collections::VecDeque<String> = materialized_link(e)?.split('/').map(|s| s.to_string()).collect();
        let mut followed = 0;
        while let Some(part) = todo.pop_front() {
            if part.is_empty() || part == "." {
                continue;
            }
            if part == ".." {
                if cwd.is_empty() {
                    return fail(format!("Working folder link resolves outside its assignment: {path}"));
                }
                cwd.pop();
                continue;
            }
            let mut joined = cwd.clone();
            joined.push(part.clone());
            let next = tree.entries.get(&joined.join("/"));
            if kind_is(next, "link") {
                followed += 1;
                if followed > 40 {
                    break;
                }
                let parts: Vec<String> = materialized_link(next.unwrap())?.split('/').map(|s| s.to_string()).collect();
                for p in parts.into_iter().rev() {
                    todo.push_front(p);
                }
                continue;
            }
            cwd.push(part);
        }
    }
    Ok(())
}

fn url_of(v: &Prim) -> R<url::Url> {
    url::Url::parse(&v.concat()).map_err(|_| failure("Invalid URL"))
}

fn origin(u: &url::Url) -> String {
    u.origin().ascii_serialization()
}

fn name_ok(name: &str) -> bool {
    let b = name.as_bytes();
    !b.is_empty() && b.len() <= 128 && b[0].is_ascii_alphanumeric() && b.iter().all(|c| c.is_ascii_alphanumeric() || *c == b'_' || *c == b'.' || *c == b'-')
}

fn require_project(b: &Obj, state: &str, project: &str, data_root: &str) -> R<()> {
    if dirname(project) != data_root || !name_ok(&basename(project)) {
        return fail("Invalid named working project");
    }
    let dir = guest_folder_dir(project, state)?;
    let identity = join2(&dir, "grant.json");
    let known = if exists(&identity) { Some(read_obj(&identity)?) } else { None };
    let grant = Grant::from(&binding_grant(b)?);
    let ok = (|| -> R<bool> {
        let k = match &known {
            Some(k) => k,
            None => return Ok(false),
        };
        if !exists(project) || realpath(project)? != project || text(k, "path").as_deref() != Some(project) {
            return Ok(false);
        }
        let kg = Grant::from(&binding_grant(k)?);
        if !kg.guest.same(&grant.guest) {
            return Ok(false);
        }
        let ku = url_of(&kg.base)?;
        let bu = url_of(&grant.base)?;
        if origin(&ku) != origin(&bu) || !ku.path().ends_with(&format!("/project-{}", folder_hash(project))) {
            return Ok(false);
        }
        Ok(exists(&join2(&dir, "checked.json")))
    })()?;
    if !ok {
        return fail("The shared project has no verified checkout on this computer");
    }
    Ok(())
}

fn list_of(b: &Obj, key: &str) -> Vec<Json> {
    match field(b, key) {
        Some(Json::Arr(a)) => a.as_ref().clone(),
        _ => Vec::new(),
    }
}

fn alias_entries(b: &Obj, state: &str, data_root: &str) -> R<OMap<String>> {
    let mut links: OMap<String> = OMap::new();
    let path = binding_path(b);
    let grant = Grant::from(&binding_grant(b)?);
    for alias in list_of(b, "aliases") {
        let a = alias.as_obj().cloned();
        let name = a.as_ref().and_then(|a| text(a, "name")).unwrap_or_default();
        if path != join2(data_root, ".laterdog-owned-work/visible") || !url_of(&grant.base)?.path().ends_with("/loose") || !name_ok(&name) || links.has(&name) {
            return fail("Invalid shared project alias in the loose working folder");
        }
        let target = join2(data_root, &name);
        let link = format!("../../{name}");
        let given = a.as_ref().and_then(|a| text(a, "target"));
        if given.as_deref() != Some(target.as_str()) && given.as_deref() != Some(link.as_str()) {
            return fail("Shared project alias does not identify its assigned path");
        }
        require_project(b, state, &target, data_root)?;
        links.set(&name, link);
    }
    Ok(links)
}

fn reconcile_aliases(path: &str, previous: &OMap<String>, next: &OMap<String>, remote: &Tree) -> R<()> {
    let mut all: OMap<String> = OMap::new();
    for (k, v) in previous.iter() {
        all.set(k, v.clone());
    }
    for (k, v) in next.iter() {
        all.set(k, v.clone());
    }
    for (name, target) in all.iter() {
        let dest = join2(path, name);
        if let Some(s) = lstat_or_none(&dest)? {
            if !s.is_symlink() || readlink(&dest)? != *target {
                return fail(format!("A working file conflicts with the shared project alias: {name}"));
            }
        }
        if next.has(name) && remote.entries.has(name) {
            return fail(format!("A durable working file conflicts with the shared project alias: {name}"));
        }
    }
    let old = lstat(path)?;
    let mut changed = false;
    for (name, _) in previous.iter() {
        if !next.has(name) && lstat_or_none(&join2(path, name))?.is_some() {
            unlink(&join2(path, name))?;
            changed = true;
        }
    }
    for (name, target) in next.iter() {
        if lstat_or_none(&join2(path, name))?.is_none() {
            symlink(target, &join2(path, name))?;
            changed = true;
        }
    }
    if changed {
        let atime = unix_seconds(((old.atime_ns / 1000) as f64) / 1e6);
        let mtime = unix_seconds(((old.mtime_ns / 1000) as f64) / 1e6);
        let ts = [timespec(atime), timespec(mtime)];
        let c = std::ffi::CString::new(path.as_bytes()).unwrap();
        let rc = unsafe { libc::utimensat(libc::AT_FDCWD, c.as_ptr(), ts.as_ptr(), 0) };
        if rc != 0 {
            return Err(io_fail(&std::io::Error::last_os_error(), "utime", path, None));
        }
    }
    Ok(())
}

fn only_sockets_and_fifos(path: &str) -> R<Vec<String>> {
    let names = read_dir_names(path)?;
    for name in &names {
        if !lstat_or_none(&join2(path, name))?.is_some_and(|found| found.is_socket_or_fifo()) {
            return Ok(Vec::new());
        }
    }
    Ok(names)
}

fn clear_only_sockets_and_fifos(path: &str, store: &Store, head: &Head) -> R<()> {
    if only_sockets_and_fifos(path)?.is_empty() {
        return Ok(());
    }
    store.require_empty(head)?;
    for name in &only_sockets_and_fifos(path)? {
        unlink(&join2(path, name))?;
    }
    Ok(())
}

pub fn retire_empty(path: &str, state: &str, only_if_deleted: bool, progress: Arc<Progress>) -> R<bool> {
    let directory = guest_folder_dir(path, state)?;
    let identity = join2(&directory, "grant.json");
    let saved = read_obj(&identity)?;
    if text(&saved, "path").as_deref() != Some(path) {
        return fail("Working folder registration differs");
    }
    let store = open_store(&saved, renew_writer(&identity, &saved), progress)?;
    let head = match store.head()? {
        None => return Ok(false),
        Some(h) => h,
    };
    if only_if_deleted && head.state != "tombstone" {
        return Ok(false);
    }
    let entry = lstat_or_none(path)?;
    if let Some(e) = &entry {
        if !e.is_dir() {
            return fail("Working folder root changed");
        }
        clear_only_sockets_and_fifos(path, &store, &head)?;
        rmdir(path)?;
    }
    if let Err(error) = store.remove_empty(&head) {
        if entry.is_some() {
            ensure_real_directory(path)?;
        }
        return Err(error);
    }
    for name in ["checked.json", "rebuilding.json", "grant.json"] {
        rm_force(&join2(&directory, name))?;
    }
    Ok(true)
}

fn preserve_memory_mirror(local: &Tree, remote: &Tree) -> R<(Tree, OMap<String>)> {
    let mut entries = local.entries.clone();
    let mut original_paths: OMap<String> = OMap::new();
    let archive = ".laterdog-preserved-memory";
    let mut linked: HashSet<String> = HashSet::new();
    for e in local.entries.values().chain(remote.entries.values()) {
        if text(e, "kind").as_deref() == Some("file") {
            if let Some(h) = field(e, "hardlink") {
                if h.truthy() {
                    linked.insert(path_of(e));
                    if let Some(hs) = h.as_str() {
                        linked.insert(hs.to_string());
                    }
                }
            }
        }
    }
    for (path, mirror) in local.entries.iter() {
        let is_memory = path == "MEMORY.md"
            || (path.starts_with("memory/")
                && path.ends_with(".md")
                && path.len() > "memory/.md".len()
                && !path[7..path.len() - 3].contains(['\n', '\r', '\u{2028}', '\u{2029}']));
        if !is_memory {
            continue;
        }
        let primary = remote.entries.get(path);
        if text(mirror, "kind").as_deref() != Some("file") || !kind_is(primary, "file") || linked.contains(path) {
            continue;
        }
        let pm = num(primary.unwrap(), "mode") as i64;
        let mm = field(mirror, "mode");
        if pm & 0o200 == 0 || !matches!(mm, Some(Json::Num(n)) if n == ((pm & 0o444) | 0o400) as f64) {
            continue;
        }
        entries.delete(path);
        let version_src = format!(
            "[{},{},{},{}]",
            json::stringify(&Json::str(path)),
            json::stringify(&field(mirror, "sha256").unwrap_or(Json::Null)),
            json::stringify(&field(mirror, "mode").unwrap_or(Json::Null)),
            json::stringify(&field(mirror, "mtimeMs").unwrap_or(Json::Null))
        );
        let version = folder_hash(&version_src);
        let preserved = format!("{archive}/{version}/{path}");
        let copy = spread(mirror);
        set(&copy, "path", Json::str(&preserved));
        let existing = entries.get(&preserved).cloned().or_else(|| remote.entries.get(&preserved).cloned());
        if let Some(x) = &existing {
            if !same_entry(Some(x), Some(&copy)) {
                return fail("A preserved memory file differs from the original");
            }
        } else {
            let mut dir = dirname(&preserved);
            while dir != "." {
                let known = entries.get(&dir).cloned().or_else(|| remote.entries.get(&dir).cloned());
                match known {
                    Some(k) if text(&k, "kind").as_deref() != Some("dir") => return fail("A preserved memory path is not a directory"),
                    Some(_) => {}
                    None => entries.set(&dir, obj(vec![("kind", Json::str("dir")), ("path", Json::str(&dir)), ("mode", Json::Num(448.0))])),
                }
                dir = dirname(&dir);
            }
            entries.set(&preserved, copy);
            original_paths.set(&preserved, path.clone());
        }
    }
    Ok((Tree { mode: local.mode, mtime: local.mtime, entries }, original_paths))
}

fn copy_excl(from: &str, to: &str) -> R<()> {
    let res = (|| -> std::io::Result<()> {
        let mut src = fs::File::open(from)?;
        let mode = src.metadata()?.permissions().mode();
        let mut dst = fs::OpenOptions::new().write(true).create_new(true).mode(mode).open(to)?;
        std::io::copy(&mut src, &mut dst)?;
        dst.set_permissions(fs::Permissions::from_mode(mode))?;
        dst.flush()
    })();
    res.map_err(|e| io_fail(&e, "copyfile", from, Some(to)))
}

#[derive(Default, Clone, Copy, Debug, PartialEq)]
pub struct Phases {
    pub lock: f64,
    pub manifest: f64,
    pub visit: f64,
    pub upload: f64,
    pub publish: f64,
    pub apply: f64,
}

impl Phases {
    pub fn time<T>(slot: &mut f64, work: impl FnOnce() -> T) -> T {
        let began = std::time::Instant::now();
        let value = work();
        *slot += began.elapsed().as_secs_f64() * 1000.0;
        value
    }

    pub fn text(&self) -> String {
        let ms = |value: f64| if value.is_finite() && value > 0.0 { value.round() as u64 } else { 0 };
        format!(
            "{{\"lock\":{},\"manifest\":{},\"visit\":{},\"upload\":{},\"publish\":{},\"apply\":{}}}",
            ms(self.lock),
            ms(self.manifest),
            ms(self.visit),
            ms(self.upload),
            ms(self.publish),
            ms(self.apply)
        )
    }
}

pub struct Receipt {
    pub revision: Json,
    pub manifest: String,
    pub changed: bool,
    pub phases: Phases,
}

impl Receipt {
    pub fn text(&self) -> String {
        let mut s = format!("{{\"revision\":{},\"manifest\":", json::stringify(&self.revision));
        json::quote(&mut s, &self.manifest);
        s.push_str(&format!(",\"changed\":{},\"phasesMs\":{}}}", self.changed, self.phases.text()));
        s
    }
}

pub fn sync_folder(binding_in: &Obj, state: &str, progress: Arc<Progress>, data_root: &str, save: bool) -> R<Receipt> {
    let mut binding = binding_in.clone();
    let bpath = binding_path(&binding);
    let dir = guest_folder_dir(&bpath, state)?;
    ensure_real_directory(&dir)?;
    let identity = join2(&dir, "grant.json");
    let snapshot = join2(&dir, "checked.json");
    let prior = if exists(&identity) { Some(read_obj(&identity)?) } else { None };
    let bgrant = Grant::from(&binding_grant(&binding)?);
    if let Some(p) = &prior {
        let pg = Grant::from(&binding_grant(p)?);
        if text(p, "path").as_deref() != Some(bpath.as_str()) || !pg.base.same(&bgrant.base) || !pg.guest.same(&bgrant.guest) {
            return fail("Working folder assignment differs from the existing guest checkout");
        }
    }
    let mut previous_aliases: OMap<String> = OMap::new();
    if let Some(p) = &prior {
        for a in list_of(p, "aliases") {
            let name = a.as_obj().and_then(|o| text(o, "name")).unwrap_or_default();
            previous_aliases.set(&name, format!("../../{name}"));
        }
    }
    if let Some(p) = &prior {
        if field(&binding, "aliases").is_none() {
            if let Some(a) = field(p, "aliases").filter(|v| v.truthy()) {
                let next = spread(&binding);
                set(&next, "aliases", a);
                binding = next;
            }
        }
        if field(&binding, "linkProjects").is_none() {
            if let Some(a) = field(p, "linkProjects").filter(|v| v.truthy()) {
                let next = spread(&binding);
                set(&next, "linkProjects", a);
                binding = next;
            }
        }
    }
    let projects: Vec<String> = list_of(&binding, "linkProjects").iter().map(|v| v.as_str().unwrap_or_default().to_string()).collect();
    for project in &projects {
        require_project(&binding, state, project, data_root)?;
    }
    let folder_root = bpath.clone();
    let link_for = |entry: &Obj| -> R<String> {
        let inert = materialized_link(entry)?;
        if !matches!(field(entry, "scopedTarget"), Some(Json::Null)) {
            return Ok(inert);
        }
        let from = dirname(&join2(&folder_root, &path_of(entry)));
        let target = text(entry, "target").unwrap_or_default();
        let to = resolve(&[&from, &target]);
        let project = projects.iter().find(|p| to == **p || to.starts_with(&format!("{p}/")));
        let project = match project {
            None => return Ok(inert),
            Some(p) => p,
        };
        match fs::canonicalize(&to) {
            Ok(actual) => {
                let actual = actual.to_string_lossy().into_owned();
                Ok(if actual == *project || actual.starts_with(&format!("{project}/")) { relative(&from, &to) } else { inert })
            }
            Err(e) if matches!(e.raw_os_error(), Some(libc::ENOENT) | Some(libc::ELOOP) | Some(libc::ENOTDIR)) => Ok(inert),
            Err(e) => Err(io_fail(&e, "lstat", &to, None)),
        }
    };
    let aliases = alias_entries(&binding, state, data_root)?;
    let store = open_store(&binding, renew_writer(&identity, &binding), progress.clone())?;
    if prior.is_none() {
        write_json(&identity, &json::stringify(&Json::Obj(binding.clone())))?;
    }
    let saved = if exists(&snapshot) { Some(read_obj(&snapshot)?) } else { None };
    if let Some(s) = &saved {
        let version_ok = matches!(field(s, "version"), Some(Json::Num(n)) if n == 1.0);
        if !version_ok || !Prim::of(field(s, "uri")).same(&bgrant.base) || !Prim::of(field(s, "guest")).same(&bgrant.guest) {
            return fail("Working folder checkpoint belongs to another assignment");
        }
    }
    let before: Option<Visit> = match &saved {
        Some(s) => {
            let mut entries: OMap<Obj> = OMap::new();
            let mut stamps: OMap<String> = OMap::new();
            for f in list_of(s, "files") {
                let fo = f.as_obj().cloned().ok_or_else(|| failure("Cannot read properties of undefined (reading 'path')"))?;
                let entry = match field(&fo, "entry") {
                    Some(Json::Obj(e)) => e,
                    _ => return fail("Cannot read properties of undefined (reading 'path')"),
                };
                let p = path_of(&entry);
                entries.set(&p, entry);
                let st = match field(&fo, "stamp") {
                    Some(Json::Str(x)) => x,
                    _ => String::from("\u{0}undefined"),
                };
                stamps.set(&p, st);
            }
            Some(Visit {
                tree: Tree { mode: num(s, "mode"), mtime: field(s, "mtimeMs").map(|v| v.to_number()), entries },
                stamps,
                rematerialize: HashSet::new(),
            })
        }
        None => None,
    };
    let present = exists(&bpath);
    let rebuilding = join2(&dir, "rebuilding.json");
    if !present {
        let mut text_out = String::from("{\"path\":");
        json::quote(&mut text_out, &bpath);
        text_out.push('}');
        write_json(&rebuilding, &text_out)?;
        ensure_real_directory(&bpath)?;
    }
    let root = lstat(&bpath)?;
    let root_id = format!("{}:{}", root.dev, root.ino);
    let mut phases = Phases::default();
    let mut kept_aside: HashSet<String> = HashSet::new();
    let mut attempt: i32 = 0;
    while attempt < 4 {
        let head = Phases::time(&mut phases.manifest, || store.head())?;
        let head = match head {
            Some(h) if h.state == "live" && h.manifest.is_some() => h,
            other => {
                return coded(
                    if other.is_some_and(|h| h.state == "tombstone") {
                        "The assigned working folder was deleted in durable storage. The computer's files were preserved."
                    } else {
                        "The assigned working folder has not been published yet"
                    },
                    FOLDER_GONE,
                )
            }
        };
        let manifest = head.manifest.clone().unwrap();
        let known = saved.as_ref().is_some_and(|s| {
            json::strict_eq(&field(s, "revision"), &Some(head.revision.clone())) && text(s, "manifest").as_deref() == Some(manifest.as_str())
        }) && before.is_some();
        let remote = if known { before.as_ref().unwrap().tree.clone() } else { Phases::time(&mut phases.manifest, || store.tree(&manifest))? };
        if known {
            store.remember_stored(&remote, &manifest);
        }
        validate_links(&remote)?;
        reconcile_aliases(&bpath, &previous_aliases, &aliases, &remote)?;
        write_json(&identity, &with_grant(&binding, &store.net.grant().json))?;
        let local = Phases::time(&mut phases.visit, || {
            visit_folder(
                &bpath,
                &VisitOptions { known: before.as_ref(), reference: Some(&remote), aliases: Some(&aliases), link_for: &link_for },
                &progress,
            )
        })?;
        validate_links(&local.tree)?;
        let replaced = exists(&rebuilding)
            || saved.as_ref().is_some_and(|s| match field(s, "rootId") {
                Some(Json::Str(r)) => !r.is_empty() && r != root_id,
                Some(v) => v.truthy(),
                None => false,
            });
        let owner = url::Url::parse(&bgrant.base.concat()).ok().and_then(|u| {
            let p = u.path().to_string();
            let rest = p.strip_prefix("/api/work-folders/v1/")?.to_string();
            let parts: Vec<&str> = rest.split('/').collect();
            if parts.len() == 2 && parts[1] == "dog" && !parts[0].is_empty() {
                Some(parts[0].to_string())
            } else {
                None
            }
        });
        let prior_mirror = match (&before, &owner) {
            (None, Some(o)) if bpath == join(&[data_root, ".laterdog", "workspaces", o]) => Some(preserve_memory_mirror(&local.tree, &remote)?),
            _ => None,
        };
        let base = if replaced { None } else { before.as_ref().map(|b| &b.tree) };
        let mine = prior_mirror.as_ref().map(|(t, _)| t).unwrap_or(&local.tree);
        let clashes: Vec<String> = clashing_files(base, mine, &remote)
            .into_iter()
            .filter(|k| !kept_aside.contains(k) && !prior_mirror.as_ref().is_some_and(|(_, o)| o.has(k)) && local.tree.entries.has(k))
            .collect();
        if !clashes.is_empty() {
            for key in clashes {
                copy_excl(&join2(&bpath, &key), &join2(&bpath, &kept_aside_name(&key)))?;
                kept_aside.insert(key);
            }
            continue;
        }
        let next = merge_folder(base, mine, &remote, &kept_aside)?;
        validate_links(&next)?;
        let mut current = Head { revision: head.revision.clone(), manifest: head.manifest.clone(), state: head.state.clone() };
        if !equal_tree(&next, &remote) {
            Phases::time(&mut phases.upload, || upload_changed(&store, &bpath, &local, &next, &remote, prior_mirror.as_ref().map(|(_, o)| o)))?;
            let after = Phases::time(&mut phases.visit, || {
                visit_folder(&bpath, &VisitOptions { known: Some(&local), reference: None, aliases: Some(&aliases), link_for: &link_for }, &progress)
            })?;
            if !equal_tree(&after.tree, &local.tree) {
                return fail("Working folder changed while a checkpoint was being prepared");
            }
            match Phases::time(&mut phases.publish, || store.publish(&next, &head.revision))? {
                None => {
                    attempt += 1;
                    continue;
                }
                Some(c) => current = c,
            }
        }
        let cur_manifest = match &current.manifest {
            Some(m) => m.clone(),
            None => return fail("Working folder head disappeared"),
        };
        let changed = !json::same(&current.revision, &head.revision);
        if save && !equal_tree(&local.tree, &next) {
            return Ok(Receipt { revision: current.revision, manifest: cur_manifest, changed, phases });
        }
        let arrivals = join2(&dir, "arrived");
        mkdir_p(&arrivals, 0o700)?;
        Phases::time(&mut phases.apply, || apply_folder(&store, &bpath, &local, &next, &link_for, Some(&arrivals)))?;
        rm_force(&arrivals)?;
        let final_visit = Phases::time(&mut phases.visit, || {
            visit_folder(&bpath, &VisitOptions { known: Some(&local), reference: Some(&next), aliases: Some(&aliases), link_for: &link_for }, &progress)
        })?;
        if !equal_tree(&final_visit.tree, &next) {
            return fail("Working folder changed while the durable checkout was arriving. Its current contents are retained.");
        }
        let mut out = String::from("{\"version\":1,\"uri\":");
        out.push_str(&match &bgrant.base {
            Prim::Str(s) => json::stringify(&Json::str(s)),
            other => json::stringify(&prim_json(other)),
        });
        if !matches!(bgrant.guest, Prim::Undef) {
            out.push_str(",\"guest\":");
            out.push_str(&json::stringify(&prim_json(&bgrant.guest)));
        }
        out.push_str(",\"revision\":");
        out.push_str(&json::stringify(&current.revision));
        out.push_str(",\"manifest\":");
        json::quote(&mut out, &cur_manifest);
        out.push_str(&format!(",\"mode\":{},\"rootId\":", json::number(next.mode)));
        json::quote(&mut out, &root_id);
        if let Some(m) = next.mtime {
            out.push_str(&format!(",\"mtimeMs\":{}", json::number(m)));
        }
        out.push_str(",\"files\":[");
        for (i, entry) in next.entries.values().enumerate() {
            if i > 0 {
                out.push(',');
            }
            out.push_str("{\"entry\":");
            out.push_str(&entry_json(entry));
            if let Some(st) = final_visit.stamps.get(&path_of(entry)) {
                out.push_str(",\"stamp\":");
                json::quote(&mut out, st);
            }
            out.push('}');
        }
        out.push_str("]}");
        write_json(&snapshot, &out)?;
        if exists(&rebuilding) {
            unlink(&rebuilding)?;
        }
        return Ok(Receipt { revision: current.revision, manifest: cur_manifest, changed, phases });
    }
    fail("The durable working folder changed concurrently. Both copies were preserved.")
}

fn prim_json(p: &Prim) -> Json {
    match p {
        Prim::Undef | Prim::Null | Prim::Other => Json::Null,
        Prim::Bool(b) => Json::Bool(*b),
        Prim::Num(n) => Json::Num(*n),
        Prim::Str(s) => Json::str(s),
    }
}
