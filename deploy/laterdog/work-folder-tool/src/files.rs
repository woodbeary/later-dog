use crate::batch;
use crate::json::{self, obj, spread, Json, Obj};
use crate::shared::*;
use crate::store::{chunk_page_texts, Net, Store};
use crate::survivors::{bring_back_deleted, only_the_folder_itself, replaced_the_folder, unlinked};
use crate::util::*;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::Write;
use std::os::unix::fs::{FileExt, OpenOptionsExt};
use std::sync::{Arc, Mutex};

pub struct Visit {
    pub tree: Tree,
    pub stamps: OMap<String>,
    pub rematerialize: HashSet<String>,
}

pub type LinkFor<'a> = &'a dyn Fn(&Obj) -> R<String>;

pub fn default_link(e: &Obj) -> R<String> {
    materialized_link(e)
}

pub fn disk_path(folder: &str, name: &str) -> R<String> {
    if !safe_path(name) {
        return fail("Invalid working folder path");
    }
    let mut path = folder.to_string();
    let parts: Vec<&str> = name.split('/').collect();
    let mut steps: Vec<Option<&str>> = vec![None];
    steps.extend(parts[..parts.len() - 1].iter().map(|p| Some(*p)));
    for part in steps {
        if let Some(p) = part {
            path = join2(&path, p);
        }
        if !lstat(&path)?.is_dir() {
            return fail("Working folder ancestor is not a directory");
        }
    }
    Ok(join2(folder, name))
}

fn clear_socket_or_fifo(path: &str) -> R<Option<Stat>> {
    match lstat_maybe(path)? {
        Some(found) if found.is_socket_or_fifo() => {
            unlink(path)?;
            Ok(None)
        }
        found => Ok(found),
    }
}

fn open_nofollow(path: &str) -> R<fs::File> {
    fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .map_err(|e| io_fail(&e, "open", path, None))
}

fn fstat(f: &fs::File) -> R<Stat> {
    f.metadata().map(|m| Stat::from(&m)).map_err(|e| io_fail(&e, "fstat", "", None))
}

fn scan_chunks(path: &str, expected: &Stat, cap: u64, progress: &Progress, each: &mut dyn FnMut(&[u8]) -> R<()>) -> R<String> {
    let file = open_nofollow(path)?;
    if fstat(&file)?.stamp() != expected.stamp() {
        return fail("Working file changed before it could be read");
    }
    let size = expected.size;
    if size > 9007199254740991 {
        return fail("Working file size cannot be represented");
    }
    let mut buffer = vec![0u8; size.min(cap) as usize];
    let mut hash = Sha256::new();
    let mut pos: u64 = 0;
    while pos < size {
        let take = buffer.len().min((size - pos) as usize);
        let mut filled = 0usize;
        while filled < take {
            let n = file
                .read_at(&mut buffer[filled..take], pos + filled as u64)
                .map_err(|e| io_fail(&e, "read", "", None))?;
            if n == 0 {
                return fail("Working file shortened while reading");
            }
            filled += n;
        }
        let bytes = &buffer[..take];
        hash.update(bytes);
        progress.tick();
        each(bytes)?;
        pos += take as u64;
    }
    if fstat(&file)?.stamp() != expected.stamp() || lstat(path)?.stamp() != expected.stamp() {
        return fail("Working file changed while reading");
    }
    Ok(hex(&hash.finalize()))
}

pub fn scan_file(path: &str, expected: &Stat, net: Option<&Net>, progress: &Progress) -> R<(String, String)> {
    let mut chunks: Vec<String> = Vec::new();
    let cap = if net.is_some() { BLOB_BYTES as u64 } else { 256 * 1024 };
    let sha = scan_chunks(path, expected, cap, progress, &mut |bytes: &[u8]| {
        if let Some(net) = net {
            chunks.push(net.put("blobs", bytes)?);
        }
        Ok(())
    })?;
    let contents = match net {
        Some(net) => net.chunk_pages(&chunks)?,
        None => String::new(),
    };
    Ok((sha, contents))
}

fn recorded_link(path: &str, target: &str, folder: &str, known: Option<&Obj>) -> R<Obj> {
    if let Some(k) = known {
        if text(k, "kind").as_deref() == Some("link") {
            let ktarget = field(k, "target");
            let mut keep = matches!(&ktarget, Some(Json::Str(t)) if t == target);
            if !keep {
                keep = materialized_link(k)? == target;
            }
            if !keep && matches!(field(k, "scopedTarget"), Some(Json::Null)) {
                let base = dirname(&join2(folder, path));
                let kt = ktarget.as_ref().and_then(|v| v.as_str().map(|s| s.to_string())).unwrap_or_default();
                keep = resolve(&[&base, target]) == resolve(&[&base, &kt]);
            }
            if keep {
                return Ok(spread(k));
            }
        }
    }
    let t = Some(Json::str(target));
    if safe_link(path, &t) {
        return Ok(obj(vec![("kind", Json::str("link")), ("path", Json::str(path)), ("target", Json::str(target))]));
    }
    let alternative = if is_absolute(target) {
        relative(&dirname(&join2(folder, path)), &resolve(&[target]))
    } else {
        target.to_string()
    };
    let scoped = if is_absolute(target) && safe_link(path, &Some(Json::str(&alternative))) { Json::str(&alternative) } else { Json::Null };
    Ok(obj(vec![
        ("kind", Json::str("link")),
        ("path", Json::str(path)),
        ("target", Json::str(target)),
        ("scopedTarget", scoped),
    ]))
}

pub struct VisitOptions<'a> {
    pub known: Option<&'a Visit>,
    pub reference: Option<&'a Tree>,
    pub aliases: Option<&'a OMap<String>>,
    pub link_for: LinkFor<'a>,
}

pub fn visit_folder(folder: &str, o: &VisitOptions, progress: &Progress) -> R<Visit> {
    let root = lstat(folder)?;
    if !root.is_dir() {
        return fail("Working folder is not a physical directory");
    }
    let mut v = Visit { tree: Tree { mode: root.perm() as f64, mtime: Some(root.mtime_ms()), entries: OMap::new() }, stamps: OMap::new(), rematerialize: HashSet::new() };
    let mut hardlinks: Vec<(String, Vec<Obj>)> = Vec::new();
    let mut hard_index: HashMap<String, usize> = HashMap::new();
    walk(folder, "", o, progress, &mut v, &mut hardlinks, &mut hard_index)?;
    for (_, group) in hardlinks.iter_mut() {
        if group.len() < 2 {
            continue;
        }
        group.sort_by(|a, b| compare_paths(&path_of(a), &path_of(b)));
        let first = path_of(&group[0]);
        for member in &group[1..] {
            set(member, "hardlink", Json::str(&first));
        }
    }
    Ok(v)
}

fn walk(
    folder: &str,
    at: &str,
    o: &VisitOptions,
    progress: &Progress,
    v: &mut Visit,
    hardlinks: &mut Vec<(String, Vec<Obj>)>,
    hard_index: &mut HashMap<String, usize>,
) -> R<()> {
    let directory = if at.is_empty() { folder.to_string() } else { disk_path(folder, at)? };
    let names = read_dir_sorted(&directory)?;
    let mut found: Vec<Option<Stat>> = Vec::with_capacity(names.len());
    for raw in &names {
        let filename = lossy(raw);
        let name = if at.is_empty() { filename.clone() } else { format!("{at}/{filename}") };
        let aliased = at.is_empty() && o.aliases.is_some_and(|a| a.has(&filename));
        if aliased || filename.as_bytes() != raw.as_slice() || !safe_path(&name) {
            found.push(None);
        } else {
            found.push(Some(lstat(&join2(&directory, &filename))?));
        }
    }
    for (index, raw) in names.iter().enumerate() {
        progress.tick();
        let filename = lossy(raw);
        if at.is_empty() {
            if let Some(target) = o.aliases.and_then(|a| a.get(&filename)) {
                let path = join2(folder, &filename);
                if !lstat(&path)?.is_symlink() || readlink(&path)? != *target {
                    return fail(format!("Shared project alias changed while scanning {filename}"));
                }
                continue;
            }
        }
        if filename.as_bytes() != raw.as_slice() {
            return fail("The working folder has a filename that cannot be represented in UTF-8");
        }
        let name = if at.is_empty() { filename.clone() } else { format!("{at}/{filename}") };
        if !safe_path(&name) {
            return fail("Invalid working folder path");
        }
        let path = join2(&directory, &filename);
        let s = match found[index].take() {
            Some(s) => s,
            None => lstat(&path)?,
        };
        if s.is_socket_or_fifo() {
            continue;
        }
        let e: Obj;
        if s.is_dir() {
            e = obj(vec![("path", Json::str(&name)), ("kind", Json::str("dir")), ("mode", Json::Num(s.perm() as f64))]);
            walk(folder, &name, o, progress, v, hardlinks, hard_index)?;
        } else if s.is_symlink() {
            let bytes = readlink_bytes(&path)?;
            let target = lossy(&bytes);
            if target.as_bytes() != bytes.as_slice() {
                return fail("Working folder link cannot be represented in UTF-8");
            }
            let known = o.known.and_then(|k| k.tree.entries.get(&name)).or_else(|| o.reference.and_then(|r| r.entries.get(&name)));
            e = recorded_link(&name, &target, folder, known)?;
            if field(&e, "mode").is_none() {
                set(&e, "mode", Json::Num(s.perm() as f64));
            }
            if target != (o.link_for)(&e)? {
                v.rematerialize.insert(name.clone());
            }
        } else if s.is_file() {
            let cached = o.known.and_then(|k| k.tree.entries.get(&name)).cloned();
            let reuse = match (&cached, o.known) {
                (Some(c), Some(k)) => text(c, "kind").as_deref() == Some("file") && k.stamps.get(&name).is_some_and(|st| *st == s.stamp()),
                _ => false,
            };
            let (sha, contents) = if reuse {
                let c = cached.unwrap();
                (field(&c, "sha256"), field(&c, "contents"))
            } else {
                let (sha, contents) = scan_file(&path, &s, None, progress)?;
                (Some(Json::Str(sha)), Some(Json::Str(contents)))
            };
            let mut pairs = vec![("path", Json::str(&name)), ("kind", Json::str("file")), ("size", Json::Num(s.size as f64)), ("mode", Json::Num(s.perm() as f64))];
            if let Some(x) = sha {
                pairs.push(("sha256", x));
            }
            if let Some(x) = contents {
                pairs.push(("contents", x));
            }
            e = obj(pairs);
            if s.nlink > 1 {
                let key = s.inode();
                match hard_index.get(&key) {
                    Some(i) => hardlinks[*i].1.push(e.clone()),
                    None => {
                        hard_index.insert(key.clone(), hardlinks.len());
                        hardlinks.push((key, vec![e.clone()]));
                    }
                }
            }
        } else {
            return fail(format!("Unsupported special file in working folder: {name}"));
        }
        set(&e, "mtimeMs", Json::Num(s.mtime_ms()));
        v.tree.entries.set(&name, e);
        v.stamps.set(&name, s.stamp());
    }
    Ok(())
}

pub fn validate_hardlinks(tree: &Tree) -> R<()> {
    for entry in tree.entries.values() {
        if text(entry, "kind").as_deref() != Some("file") {
            continue;
        }
        let hl = match field(entry, "hardlink") {
            None => continue,
            Some(h) => h,
        };
        let hl_text = hl.as_str().map(|s| s.to_string());
        let source = hl_text.as_ref().and_then(|h| tree.entries.get(h));
        let eq = |k: &str| json::strict_eq(&source.and_then(|s| field(s, k)), &field(entry, k));
        let bad = !safe_path_value(&Some(hl.clone()))
            || compare_paths(hl_text.as_deref().unwrap_or(""), &path_of(entry)) != std::cmp::Ordering::Less
            || !kind_is(source, "file")
            || source.is_some_and(|s| field(s, "hardlink").is_some())
            || !eq("sha256")
            || !eq("mode")
            || !eq("size")
            || !same_time(&source.and_then(|s| field(s, "mtimeMs")), &field(entry, "mtimeMs"))
            || (source.is_some_and(|s| truthy(s, "contents")) && truthy(entry, "contents") && !eq("contents"));
        if bad {
            return fail(format!("Working folder hard link does not match its assigned original file: {}", path_of(entry)));
        }
    }
    Ok(())
}

pub fn clashing_files(base: Option<&Tree>, local: &Tree, remote: &Tree) -> Vec<String> {
    let mut clashes = Vec::new();
    for key in local.entries.keys() {
        let before = base.and_then(|b| b.entries.get(key));
        let a = local.entries.get(key);
        let b = remote.entries.get(key);
        if !kind_is(a, "file") || !kind_is(b, "file") || a.is_some_and(|a| field(a, "hardlink").is_some()) {
            continue;
        }
        if same_entry(a, b) || same_entry(a, before) || same_entry(b, before) {
            continue;
        }
        clashes.push(key.clone());
    }
    clashes
}

pub fn merge_folder(base: Option<&Tree>, local: &Tree, remote: &Tree, take_remote: &HashSet<String>) -> R<Tree> {
    let mut entries: OMap<Obj> = OMap::new();
    let mut changed_after_delete: Vec<String> = Vec::new();
    let mut keys: OMap<()> = OMap::new();
    if let Some(b) = base {
        for k in b.entries.keys() {
            keys.set(k, ());
        }
    }
    for k in local.entries.keys() {
        keys.set(k, ());
    }
    for k in remote.entries.keys() {
        keys.set(k, ());
    }
    for key in keys.keys() {
        let before = base.and_then(|b| b.entries.get(key));
        let a = local.entries.get(key);
        let b = remote.entries.get(key);
        let chosen: Option<Obj>;
        let mode_before = before.filter(|old| kind_is(Some(*old), "dir")).and_then(|old| field(old, "mode"));
        let mode_of = |side: Option<&Obj>| side.and_then(|entry| field(entry, "mode"));
        let keeps_mode = |side: Option<&Obj>| mode_before.is_some() && json::strict_eq(&mode_of(side), &mode_before);
        if kind_is(a, "dir") && kind_is(b, "dir") && (json::strict_eq(&mode_of(a), &mode_of(b)) || keeps_mode(a) || keeps_mode(b)) {
            let am = field(a.unwrap(), "mtimeMs").map(|v| v.to_number()).unwrap_or(f64::NEG_INFINITY);
            let bm = field(b.unwrap(), "mtimeMs").map(|v| v.to_number()).unwrap_or(f64::NEG_INFINITY);
            let m = if am.is_nan() || bm.is_nan() { f64::NAN } else { am.max(bm) };
            let c = spread(a.unwrap());
            if keeps_mode(a) {
                if let Some(mode) = mode_of(b) {
                    set(&c, "mode", mode);
                }
            }
            set(&c, "mtimeMs", Json::Num(m));
            chosen = Some(c);
        } else if same_entry(a, b) || same_entry(a, before) {
            chosen = b.cloned();
        } else if same_entry(b, before) {
            chosen = a.cloned();
        } else if replaced_the_folder(before, a, b) {
            chosen = b.cloned();
        } else if replaced_the_folder(before, b, a) {
            chosen = a.cloned();
        } else if take_remote.contains(key) && kind_is(a, "file") && kind_is(b, "file") {
            chosen = b.cloned();
        } else if let (Some(old), Some(kept), true) = (before, a.or(b), a.is_none() || b.is_none()) {
            if only_the_folder_itself(old, kept) || same_entry(Some(&unlinked(old)), Some(kept)) {
                chosen = None;
            } else {
                chosen = Some(kept.clone());
                changed_after_delete.push(key.clone());
            }
        } else {
            return fail(format!("Working folder changed on both the computer and durable storage: {key}"));
        }
        if let Some(c) = chosen {
            if matches!(field(&c, "mtimeMs"), Some(Json::Num(n)) if n == f64::NEG_INFINITY) {
                c.borrow_mut().remove("mtimeMs");
            }
            entries.set(key, c);
        }
    }
    for path in bring_back_deleted(&mut entries, local, remote, changed_after_delete) {
        let Some(entry) = entries.get(&path).cloned() else { continue };
        let Some(original) = text(&entry, "hardlink") else { continue };
        let plain = unlinked(&entry);
        if kind_is(Some(&entry), "file") && !same_entry(Some(&plain), entries.get(&original)) {
            entries.set(&path, plain);
        }
    }
    for key in entries.keys() {
        if let Some(slash) = key.rfind('/') {
            if !kind_is(entries.get(&key[..slash]), "dir") {
                return fail(format!("Working folder has conflicting changes under {key}"));
            }
        }
    }
    let prior = base.map(|b| b.mode);
    let result_mode = if local.mode == remote.mode || Some(local.mode) == prior || prior.is_none() {
        Some(remote.mode)
    } else if Some(remote.mode) == prior {
        Some(local.mode)
    } else {
        None
    };
    let mode = match result_mode {
        Some(m) => m,
        None => return fail("Working folder permissions changed on both sides"),
    };
    let (lm, rm, bm) = (local.mtime, remote.mtime, base.and_then(|b| b.mtime));
    let time = if base.is_none() {
        rm
    } else if same_time_num(lm, bm) {
        rm
    } else if same_time_num(rm, bm) {
        lm
    } else {
        let l = lm.unwrap_or(0.0);
        let r = rm.unwrap_or(0.0);
        Some(if l.is_nan() || r.is_nan() { f64::NAN } else { l.max(r) })
    };
    Ok(Tree { mode, mtime: time, entries })
}

pub fn equal_tree(a: &Tree, b: &Tree) -> bool {
    a.mode == b.mode
        && same_time_num(a.mtime, b.mtime)
        && a.entries.len() == b.entries.len()
        && a.entries.iter().all(|(k, e)| same_entry(Some(e), b.entries.get(k)))
}

fn parallel<T: Sync, F: Fn(&T) -> R<()> + Sync>(values: &[T], operation: F) -> R<()> {
    let next = Mutex::new(0usize);
    let failed: Mutex<Option<Fail>> = Mutex::new(None);
    std::thread::scope(|scope| {
        for _ in 0..6.min(values.len()) {
            scope.spawn(|| loop {
                if failed.lock().unwrap().is_some() {
                    return;
                }
                let i = {
                    let mut n = next.lock().unwrap();
                    if *n >= values.len() {
                        return;
                    }
                    *n += 1;
                    *n - 1
                };
                if let Err(e) = operation(&values[i]) {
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

struct Upload {
    path: String,
    source: String,
    sha: String,
    stamp: Option<String>,
    size: u64,
}

fn upload_one(net: &Net, folder: &str, u: &Upload) -> R<String> {
    let path = disk_path(folder, &u.source)?;
    let s = lstat(&path)?;
    if u.stamp.as_deref() != Some(s.stamp().as_str()) {
        return fail(format!("Working file changed before its checkpoint: {}", u.path));
    }
    let (sha, contents) = scan_file(&path, &s, Some(net), &net.progress)?;
    if sha != u.sha {
        return fail(format!("Working file changed during its checkpoint: {}", u.path));
    }
    Ok(contents)
}

struct SmallFile {
    path: String,
    bytes: Vec<u8>,
    contents: String,
    pages: Vec<(String, String)>,
}

fn upload_together(net: &Net, folder: &str, members: &[&Upload]) -> R<Option<Vec<(String, String)>>> {
    if net.batch_off() || members.len() < 2 {
        return Ok(None);
    }
    let mut read: Vec<SmallFile> = Vec::new();
    for u in members {
        let path = disk_path(folder, &u.source)?;
        let s = lstat(&path)?;
        if u.stamp.as_deref() != Some(s.stamp().as_str()) {
            return fail(format!("Working file changed before its checkpoint: {}", u.path));
        }
        if s.size > batch::SMALL_FILE_BYTES {
            return Ok(None);
        }
        let mut bytes: Vec<u8> = Vec::with_capacity(s.size as usize);
        let sha = scan_chunks(&path, &s, BLOB_BYTES as u64, &net.progress, &mut |chunk: &[u8]| {
            bytes.extend_from_slice(chunk);
            Ok(())
        })?;
        if sha != u.sha {
            return fail(format!("Working file changed during its checkpoint: {}", u.path));
        }
        let chunks: Vec<String> = if bytes.is_empty() { Vec::new() } else { vec![sha] };
        let (contents, levels) = chunk_page_texts(&chunks);
        read.push(SmallFile { path: u.path.clone(), bytes, contents, pages: levels.into_iter().flatten().collect() });
    }
    let fresh: Vec<(String, String)> = {
        let cache = net.cache.lock().unwrap();
        let mut fresh: Vec<(String, String)> = Vec::new();
        for (hash, text) in read.iter().flat_map(|f| f.pages.iter()) {
            if !cache.contains_key(hash) && !fresh.iter().any(|(h, _)| h == hash) {
                fresh.push((hash.clone(), text.clone()));
            }
        }
        fresh
    };
    let mut sent: Vec<batch::Sent> = Vec::new();
    let mut seen: HashSet<&str> = HashSet::new();
    for (u, file) in members.iter().zip(read.iter()) {
        if !file.bytes.is_empty() && seen.insert(u.sha.as_str()) {
            sent.push(batch::Sent { kind: "blobs", sha: &u.sha, bytes: &file.bytes });
        }
    }
    for (hash, text) in &fresh {
        sent.push(batch::Sent { kind: "manifests", sha: hash, bytes: text.as_bytes() });
    }
    if !batch::put_batch(net, &sent) {
        return Ok(None);
    }
    drop(sent);
    let mut cache = net.cache.lock().unwrap();
    for (hash, text) in fresh {
        cache.insert(hash, text);
    }
    Ok(Some(read.into_iter().map(|f| (f.path, f.contents)).collect()))
}

pub fn upload_changed(store: &Store, folder: &str, visit: &Visit, tree: &Tree, remote: &Tree, original_paths: Option<&OMap<String>>) -> R<()> {
    let changed: Vec<Obj> = tree.entries.values().filter(|e| text(e, "kind").as_deref() == Some("file") && !truthy(e, "contents")).cloned().collect();
    let mut work: Vec<(Obj, Upload)> = Vec::new();
    for entry in changed {
        let path = path_of(&entry);
        let previous = remote.entries.get(&path);
        if kind_is(previous, "file") {
            let p = previous.unwrap();
            if json::strict_eq(&field(p, "sha256"), &field(&entry, "sha256")) && json::strict_eq(&field(p, "size"), &field(&entry, "size")) {
                set(&entry, "contents", field(p, "contents").unwrap_or(Json::Null));
                continue;
            }
        }
        let source = original_paths.and_then(|o| o.get(&path)).cloned().unwrap_or_else(|| path.clone());
        let stamp = visit.stamps.get(&source).cloned();
        let sha = text(&entry, "sha256").unwrap_or_default();
        let size = num(&entry, "size").max(0.0) as u64;
        work.push((entry, Upload { path, source, sha, stamp, size }));
    }
    let jobs: Vec<&Upload> = work.iter().map(|(_, u)| u).collect();
    let groups = batch::groups(&jobs.iter().map(|u| u.size).collect::<Vec<_>>(), batch::BATCH_OBJECTS / 2);
    let results: Mutex<HashMap<String, String>> = Mutex::new(HashMap::new());
    let net = store.net.clone();
    let outcome = parallel(&groups, |group| {
        let members: Vec<&Upload> = group.iter().map(|index| jobs[*index]).collect();
        if let Some(stored) = upload_together(&net, folder, &members)? {
            results.lock().unwrap().extend(stored);
            return Ok(());
        }
        for u in members {
            let contents = upload_one(&net, folder, u)?;
            results.lock().unwrap().insert(u.path.clone(), contents);
        }
        Ok(())
    });
    let results = results.into_inner().unwrap();
    for (entry, u) in &work {
        if let Some(c) = results.get(&u.path) {
            set(entry, "contents", Json::str(c));
        }
    }
    outcome
}

enum Material {
    Link { target: String, mtime: Option<f64> },
    File { contents: String, sha: String, size: f64, mode: u32, mtime: Option<f64> },
}

struct Job {
    path: String,
    tmp: String,
    material: Material,
}

fn mtime_of(e: &Obj) -> Option<f64> {
    field(e, "mtimeMs").map(|v| v.to_number())
}

fn file_sha256(path: &str) -> R<String> {
    let mut f = fs::File::open(path).map_err(|e| io_fail(&e, "open", path, None))?;
    let mut h = Sha256::new();
    std::io::copy(&mut f, &mut h).map_err(|e| io_fail(&e, "read", path, None))?;
    Ok(hex(&h.finalize()))
}

fn copy_file(from: &str, to: &str) -> R<()> {
    fs::copy(from, to).map(|_| ()).map_err(|e| io_fail(&e, "copyfile", from, Some(to)))
}

fn fetch_together(net: &Net, jobs: &[Job], arrivals: &str) {
    let mut wanted: Vec<(String, u64)> = Vec::new();
    let mut seen: HashSet<&str> = HashSet::new();
    for job in jobs {
        if let Material::File { sha, size, .. } = &job.material {
            let small = *size >= 1.0 && *size <= batch::SMALL_FILE_BYTES as f64;
            if small && valid_hash(sha) && seen.insert(sha.as_str()) && !exists(&join2(arrivals, sha)) {
                wanted.push((sha.clone(), *size as u64));
            }
        }
    }
    if wanted.len() < 2 || net.batch_off() {
        return;
    }
    let groups = batch::groups(&wanted.iter().map(|(_, size)| *size).collect::<Vec<_>>(), batch::BATCH_OBJECTS);
    let _ = parallel(&groups, |group| {
        let hashes: Vec<String> = group.iter().map(|index| wanted[*index].0.clone()).collect();
        for (sha, bytes) in batch::get_batch(net, "blobs", &hashes) {
            net.progress.tick();
            let part = join2(arrivals, &format!("{sha}.{}", random_uuid()));
            let kept = fs::write(&part, &bytes).is_ok() && fs::rename(&part, join2(arrivals, &sha)).is_ok();
            if !kept {
                let _ = fs::remove_file(&part);
            }
        }
        Ok(())
    });
}

fn materialize(net: &Net, job: &Job, arrivals: Option<&str>) -> R<()> {
    match &job.material {
        Material::Link { target, mtime } => {
            symlink(target, &job.tmp)?;
            if let Some(m) = mtime {
                set_times(&job.tmp, file_seconds(*m), false, "lutime")?;
            }
        }
        Material::File { contents, sha, size, mode, mtime } => {
            let kept = arrivals.map(|a| join2(a, sha));
            if let Some(k) = &kept {
                let present = lstat_maybe(k)?;
                if present.is_some_and(|p| p.size as f64 == *size) && file_sha256(k)? == *sha {
                    copy_file(k, &job.tmp)?;
                    chmod(&job.tmp, *mode)?;
                    if let Some(m) = mtime {
                        set_times(&job.tmp, file_seconds(*m), true, "utime")?;
                    }
                    return Ok(());
                }
            }
            let mut hash = Sha256::new();
            let mut bytes: f64 = 0.0;
            let mut out = fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&job.tmp)
                .map_err(|e| io_fail(&e, "open", &job.tmp, None))?;
            net.chunk_leaves(contents, 0, &mut |id: &str| {
                let chunk = net.read("blobs", id)?;
                bytes += chunk.len() as f64;
                if bytes > *size || chunk.is_empty() {
                    return fail("Invalid working folder file length");
                }
                hash.update(&chunk);
                out.write_all(&chunk).map_err(|e| io_fail(&e, "write", "", None))
            })?;
            if bytes != *size || hex(&hash.finalize()) != *sha {
                return fail("Working folder file checksum mismatch");
            }
            if let Some(k) = &kept {
                let _ = fs::copy(&job.tmp, k);
            }
            use std::os::unix::fs::PermissionsExt;
            out.set_permissions(fs::Permissions::from_mode(*mode)).map_err(|e| io_fail(&e, "fchmod", "", None))?;
            if let Some(m) = mtime {
                set_times_fd(&out, file_seconds(*m))?;
            }
            out.sync_all().map_err(|e| io_fail(&e, "fsync", "", None))?;
        }
    }
    Ok(())
}

fn js_object_order(pairs: &[(String, String)]) -> Vec<(String, String)> {
    let index = |k: &str| -> Option<u64> {
        if k == "0" {
            return Some(0);
        }
        if k.is_empty() || k.starts_with('0') || !k.bytes().all(|c| c.is_ascii_digit()) || k.len() > 10 {
            return None;
        }
        k.parse::<u64>().ok().filter(|n| *n < 4294967295)
    };
    let mut ints: Vec<(u64, String, String)> = Vec::new();
    let mut rest: Vec<(String, String)> = Vec::new();
    let mut seen: HashMap<String, usize> = HashMap::new();
    for (k, v) in pairs {
        if let Some(i) = seen.get(k) {
            if let Some(n) = index(k) {
                if let Some(slot) = ints.iter_mut().find(|x| x.0 == n) {
                    slot.2 = v.clone();
                }
            } else {
                rest[*i].1 = v.clone();
            }
            continue;
        }
        match index(k) {
            Some(n) => {
                seen.insert(k.clone(), 0);
                ints.push((n, k.clone(), v.clone()));
            }
            None => {
                seen.insert(k.clone(), rest.len());
                rest.push((k.clone(), v.clone()));
            }
        }
    }
    ints.sort_by_key(|x| x.0);
    ints.into_iter().map(|(_, k, v)| (k, v)).chain(rest).collect()
}

pub fn apply_folder(store: &Store, folder: &str, local: &Visit, wanted: &Tree, link_for: LinkFor, arrivals: Option<&str>) -> R<()> {
    let changed: Vec<Obj> = wanted
        .entries
        .values()
        .filter(|e| {
            let p = path_of(e);
            local.rematerialize.contains(&p) || !same_entry(Some(e), local.tree.entries.get(&p))
        })
        .cloned()
        .collect();
    let removed: Vec<Obj> = local
        .tree
        .entries
        .values()
        .filter(|e| {
            let p = path_of(e);
            match wanted.entries.get(&p) {
                None => true,
                Some(w) => text(w, "kind") != text(e, "kind"),
            }
        })
        .cloned()
        .collect();
    if changed.is_empty() && removed.is_empty() && local.tree.mode == wanted.mode && same_time_num(local.tree.mtime, wanted.mtime) {
        return Ok(());
    }
    let mut required = 0.0f64;
    for e in &changed {
        if text(e, "kind").as_deref() == Some("file") && !truthy(e, "hardlink") {
            required += num(e, "size");
        }
    }
    let parent = dirname(folder);
    if required > 0.0 && free_bytes(&parent)? < required + 256.0 * 1024.0 * 1024.0 {
        return fail("The computer has insufficient free space for the working folder update");
    }
    let staging = {
        let mut made = None;
        for _ in 0..100 {
            let candidate = join2(&parent, &format!(".laterdog-work-update-{}", random_name(6)));
            match mkdir(&candidate, 0o700) {
                Ok(()) => {
                    made = Some(candidate);
                    break;
                }
                Err(e) if errno_of(&e) == Some("EEXIST") => continue,
                Err(e) => {
                    let prefix = join2(&parent, ".laterdog-work-update-");
                    return Err(Fail { message: e.message.replace(&candidate, &format!("{prefix}XXXXXX")).replace("mkdir", "mkdtemp"), code: e.code });
                }
            }
        }
        made.ok_or_else(|| failure("EEXIST: file already exists, mkdtemp"))?
    };
    let mut backups: Vec<(String, String)> = Vec::new();
    let mut backup_of: HashMap<String, String> = HashMap::new();
    for e in removed.iter().chain(changed.iter()) {
        let p = path_of(e);
        if local.tree.entries.has(&p) {
            let name = format!("former-{}", random_uuid());
            if let Some(slot) = backups.iter_mut().find(|(k, _)| *k == p) {
                slot.1 = name.clone();
            } else {
                backups.push((p.clone(), name.clone()));
            }
            backup_of.insert(p, name);
        }
    }
    let mut changed_original = false;
    let result = (|| -> R<()> {
        let mut jobs: Vec<Job> = Vec::new();
        for e in &changed {
            let kind = text(e, "kind").unwrap_or_default();
            if kind == "dir" || (kind == "file" && truthy(e, "hardlink")) {
                continue;
            }
            let tmp = join2(&staging, &random_uuid());
            let material = if kind == "link" {
                Material::Link { target: link_for(e)?, mtime: mtime_of(e) }
            } else if kind == "file" {
                Material::File {
                    contents: text(e, "contents").unwrap_or_default(),
                    sha: text(e, "sha256").unwrap_or_default(),
                    size: num(e, "size"),
                    mode: num(e, "mode") as u32,
                    mtime: mtime_of(e),
                }
            } else {
                continue;
            };
            jobs.push(Job { path: path_of(e), tmp, material });
        }
        let net = store.net.clone();
        if let Some(arrivals) = arrivals {
            fetch_together(&net, &jobs, arrivals);
        }
        parallel(&jobs, |job| materialize(&net, job, arrivals))?;
        let material: HashMap<String, String> = jobs.iter().map(|j| (j.path.clone(), j.tmp.clone())).collect();
        let mut recovery = String::from("{\"folder\":");
        json::quote(&mut recovery, folder);
        recovery.push_str(",\"backups\":{");
        for (i, (k, v)) in js_object_order(&backups).iter().enumerate() {
            if i > 0 {
                recovery.push(',');
            }
            json::quote(&mut recovery, k);
            recovery.push(':');
            json::quote(&mut recovery, v);
        }
        recovery.push_str("}}");
        write_plain(&join2(&staging, "recovery.json"), recovery.as_bytes(), 0o600)?;
        let mut moved_inodes: HashSet<String> = HashSet::new();
        let mut by_length = removed.clone();
        by_length.sort_by(|a, b| path_of(b).len().cmp(&path_of(a).len()));
        for e in &by_length {
            let p = path_of(e);
            let path = disk_path(folder, &p)?;
            let s = lstat(&path)?;
            if text(e, "kind").as_deref() == Some("dir") {
                if !s.is_dir() || (s.perm() as f64) != num(e, "mode") {
                    return fail(format!("Working folder directory changed during checkout: {p}"));
                }
                for name in read_dir_names(&path)? {
                    clear_socket_or_fifo(&join2(&path, &name))?;
                }
                rmdir(&path)?;
                changed_original = true;
            } else {
                let tmp = join2(&staging, &backup_of[&p]);
                rename(&path, &tmp)?;
                moved_inodes.insert(s.inode());
                changed_original = true;
                let moved = lstat(&tmp)?;
                let prefix = format!("{}:{}:{}:{}:{}:", moved.dev, moved.ino, moved.size, moved.mode, moved.mtime_ns);
                if !local.stamps.get(&p).is_some_and(|st| st.starts_with(&prefix)) {
                    let _ = fs::hard_link(&tmp, &path);
                    return fail(format!("Working file changed during removal: {p}"));
                }
            }
        }
        let mut dirs: Vec<&Obj> = changed.iter().filter(|e| text(e, "kind").as_deref() == Some("dir")).collect();
        dirs.sort_by(|a, b| path_of(a).len().cmp(&path_of(b).len()));
        for e in dirs {
            let p = path_of(e);
            let path = disk_path(folder, &p)?;
            match clear_socket_or_fifo(&path)? {
                None => mkdir(&path, 0o700)?,
                Some(s) => {
                    if !s.is_dir() || !kind_is(local.tree.entries.get(&p), "dir") {
                        return fail(format!("Unexpected working folder directory: {p}"));
                    }
                }
            }
        }
        let install = |e: &Obj, path: &str, moved_inodes: &mut HashSet<String>| -> R<()> {
            let kind = text(e, "kind").unwrap_or_default();
            if kind == "link" {
                symlink(&link_for(e)?, path)?;
                if let Some(m) = mtime_of(e) {
                    set_times(path, file_seconds(m), false, "lutime")?;
                }
            } else if kind == "file" && truthy(e, "hardlink") {
                let hl = text(e, "hardlink").unwrap_or_default();
                let src = match material.get(&hl) {
                    Some(m) => m.clone(),
                    None => disk_path(folder, &hl)?,
                };
                let current = lstat(&src)?;
                if !current.is_file()
                    || current.size as f64 != num(e, "size")
                    || current.perm() as f64 != num(e, "mode")
                    || !same_time(&Some(Json::Num(current.mtime_ms())), &field(e, "mtimeMs"))
                {
                    return fail(format!("Working folder hard link source changed during checkout: {hl}"));
                }
                hard_link(&src, path)?;
                moved_inodes.insert(current.inode());
            } else {
                hard_link(&material[&path_of(e)], path)?;
            }
            Ok(())
        };
        let mut rest: Vec<&Obj> = changed.iter().filter(|e| text(e, "kind").as_deref() != Some("dir")).collect();
        rest.sort_by_key(|e| (text(e, "kind").as_deref() == Some("file") && truthy(e, "hardlink")) as u8);
        for e in rest {
            let p = path_of(e);
            let path = disk_path(folder, &p)?;
            match clear_socket_or_fifo(&path)? {
                Some(s) => {
                    let expected = local.stamps.get(&p).cloned();
                    let current = s.stamp();
                    let cut = |x: &str| x[..x.rfind(':').unwrap_or(0)].to_string();
                    if expected.as_deref() != Some(current.as_str())
                        && !(moved_inodes.contains(&s.inode()) && expected.as_deref().map(cut) == Some(cut(&current)))
                    {
                        return fail(format!("Working file changed during checkout: {p}"));
                    }
                    let backup = match backup_of.get(&p) {
                        Some(b) => join2(&staging, b),
                        None => return fail("The \"path\" argument must be of type string. Received undefined"),
                    };
                    rename(&path, &backup)?;
                    moved_inodes.insert(s.inode());
                    changed_original = true;
                    let moved = lstat(&backup)?;
                    if moved.dev != s.dev || moved.ino != s.ino || moved.size != s.size || moved.mtime_ns != s.mtime_ns {
                        let _ = fs::hard_link(&backup, &path);
                        return fail(format!("Working file changed during replacement: {p}"));
                    }
                    if let Err(error) = install(e, &path, &mut moved_inodes) {
                        let _ = fs::hard_link(&backup, &path);
                        return Err(error);
                    }
                }
                None => install(e, &path, &mut moved_inodes)?,
            }
        }
        let mut affected: OMap<()> = OMap::new();
        for e in changed.iter().chain(removed.iter()) {
            let mut name = path_of(e);
            while let Some(i) = name.rfind('/') {
                name = name[..i].to_string();
                affected.set(&name, ());
            }
            if text(e, "kind").as_deref() == Some("dir") {
                affected.set(&path_of(e), ());
            }
        }
        let mut names: Vec<String> = affected.keys().cloned().collect();
        names.sort_by(|a, b| b.len().cmp(&a.len()));
        for name in names {
            let e = match wanted.entries.get(&name) {
                Some(e) if text(e, "kind").as_deref() == Some("dir") => e,
                _ => continue,
            };
            let path = disk_path(folder, &name)?;
            chmod(&path, num(e, "mode") as u32)?;
            if let Some(m) = mtime_of(e) {
                set_times(&path, file_seconds(m), true, "utime")?;
            }
        }
        if local.tree.mode != wanted.mode {
            chmod(folder, wanted.mode as u32)?;
        }
        if let Some(m) = wanted.mtime {
            set_times(folder, file_seconds(m), true, "utime")?;
        }
        Ok(())
    })();
    if let Err(e) = result {
        if changed_original {
            return Err(Fail { message: format!("{}. Prior working files were retained in {staging}", e.message), code: None });
        }
        rm_force(&staging)?;
        return Err(e);
    }
    rm_force(&staging)?;
    Ok(())
}

pub fn first_publish_visit(folder: &str, progress: &Progress) -> R<Visit> {
    visit_folder(folder, &VisitOptions { known: None, reference: None, aliases: None, link_for: &default_link }, progress)
}

pub fn arc_net(store: &Store) -> Arc<Net> {
    store.net.clone()
}
