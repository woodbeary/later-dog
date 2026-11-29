use serde::Deserialize;
use serde_json::value::RawValue;
use serde_json::{json, Value};
use std::borrow::Cow;
use sha2::{Digest, Sha256};
use std::cmp::Ordering as Order;
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{self, BufRead, ErrorKind, Read, Write};
use std::os::unix::fs::{FileTypeExt, MetadataExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{channel, Receiver, Sender};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const CHUNK_BYTES: usize = 8 * 1024 * 1024;
const LISTING_PARALLEL: usize = 32;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
const UPLOAD_TIMEOUT: Duration = Duration::from_secs(120);
const SKIPPED_NAMES: [&str; 12] = ["node_modules", ".cache", ".tmp", ".npm", ".pnpm-store", "Cache", "Code Cache", "GPUCache", "ShaderCache", "Crashpad", ".Trash", "lost+found"];
const REFRESH_LOCK_NAMES: [&str; 2] = [".oauth_refresh.lock", ".oauth_refresh.lock.owner"];
const SKIPPED_SUFFIXES: [&str; 3] = ["-wal", "-shm", "-journal"];
const SKIPPED_PATHS: [&str; 1] = [".local/share/pnpm"];
const RESTORING_PREFIX: &str = ".laterdog-restoring-";
const LOCK_DIRECTORY_SUFFIX: &str = ".lock";
const DATABASE_SUFFIXES: [&str; 3] = [".sqlite", ".sqlite3", ".db"];
const REASON_HEADER: &str = "laterdog-reason";
const BIG_FILE_BYTES: u64 = 1024 * 1024;
const BIG_FILES_AT_ONCE: usize = 8;

fn js_order(left: &str, right: &str) -> Order {
    left.encode_utf16().cmp(right.encode_utf16())
}

fn walk_order(left: &str, right: &str) -> Order {
    let left_names: Vec<&str> = left.split('/').collect();
    let right_names: Vec<&str> = right.split('/').collect();
    for (a, b) in left_names.iter().zip(right_names.iter()) {
        match js_order(a, b) {
            Order::Equal => continue,
            other => return other,
        }
    }
    left_names.len().cmp(&right_names.len())
}

fn skipped(name: &str, directory: bool) -> bool {
    SKIPPED_NAMES.contains(&name)
        || REFRESH_LOCK_NAMES.contains(&name)
        || name.starts_with(RESTORING_PREFIX)
        || (!directory && SKIPPED_SUFFIXES.iter().any(|suffix| name.ends_with(suffix)))
}

fn skipped_path(path: &str) -> bool {
    SKIPPED_PATHS.iter().any(|root| path == *root || path.starts_with(&format!("{root}/")))
}

fn held_lock(name: &str) -> bool {
    name.ends_with(LOCK_DIRECTORY_SUFFIX)
}

fn is_database(path: &str) -> bool {
    DATABASE_SUFFIXES.iter().any(|suffix| path.ends_with(suffix))
}

fn mtime_ms(info: &fs::Metadata) -> f64 {
    (info.mtime() as f64 * 1e3 + info.mtime_nsec() as f64 / 1e6).floor()
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn number(value: f64) -> Value {
    if value.fract() == 0.0 && value.abs() < 9.0e15 {
        json!(value as i64)
    } else {
        json!(value)
    }
}

fn now_ms() -> f64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|elapsed| elapsed.as_secs_f64() * 1e3).unwrap_or(0.0)
}

fn errno_name(error: &io::Error) -> String {
    let name = match error.raw_os_error() {
        Some(libc::ENOENT) => "ENOENT",
        Some(libc::EACCES) => "EACCES",
        Some(libc::EPERM) => "EPERM",
        Some(libc::EISDIR) => "EISDIR",
        Some(libc::ENOTDIR) => "ENOTDIR",
        Some(libc::EIO) => "EIO",
        Some(libc::EMFILE) => "EMFILE",
        Some(libc::ENFILE) => "ENFILE",
        Some(libc::ELOOP) => "ELOOP",
        Some(libc::ECONNREFUSED) => "ECONNREFUSED",
        Some(libc::ECONNRESET) => "ECONNRESET",
        Some(libc::ETIMEDOUT) => "ETIMEDOUT",
        Some(libc::EPIPE) => "EPIPE",
        Some(libc::EHOSTUNREACH) => "EHOSTUNREACH",
        Some(libc::ENETUNREACH) => "ENETUNREACH",
        Some(libc::ENOSPC) => "ENOSPC",
        _ => "",
    };
    if name.is_empty() {
        match error.kind() {
            ErrorKind::TimedOut => "TimeoutError".to_string(),
            ErrorKind::ConnectionRefused => "ECONNREFUSED".to_string(),
            ErrorKind::ConnectionReset | ErrorKind::ConnectionAborted | ErrorKind::BrokenPipe | ErrorKind::UnexpectedEof => "ECONNRESET".to_string(),
            _ => error.to_string(),
        }
    } else {
        name.to_string()
    }
}

#[derive(Debug)]
enum Failure {
    Missing,
    Reason(String),
}

impl Failure {
    fn io(error: io::Error) -> Failure {
        if error.kind() == ErrorKind::NotFound {
            Failure::Missing
        } else {
            Failure::Reason(errno_name(&error))
        }
    }

    fn reason(&self) -> Option<String> {
        match self {
            Failure::Missing => None,
            Failure::Reason(reason) => Some(reason.chars().take(120).collect()),
        }
    }
}

fn request_failure(error: ureq::Error) -> String {
    match error {
        ureq::Error::Timeout(_) => "TimeoutError".to_string(),
        ureq::Error::Io(error) => errno_name(&error),
        ureq::Error::HostNotFound => "ENOTFOUND".to_string(),
        ureq::Error::ConnectionFailed => "ECONNREFUSED".to_string(),
        other => other.to_string(),
    }
}

struct Store {
    agent: ureq::Agent,
    pieces: String,
    authorization: Option<String>,
    host: Option<String>,
}

impl Store {
    fn from_environment(parallel: usize) -> Result<Store, String> {
        let pieces = std::env::var("LATERDOG_SAVE_PIECES").map_err(|_| "LATERDOG_SAVE_PIECES is missing".to_string())?;
        let authorization = std::env::var("LATERDOG_SAVE_TOKEN").ok().filter(|token| !token.is_empty()).map(|token| format!("Bearer {token}"));
        let host = std::env::var("LATERDOG_SAVE_HOST").ok().filter(|host| !host.is_empty());
        let agent: ureq::Agent = ureq::Agent::config_builder()
            .http_status_as_error(false)
            .timeout_connect(Some(Duration::from_secs(10)))
            .max_idle_connections(parallel * 2)
            .max_idle_connections_per_host(parallel * 2)
            .build()
            .into();
        Ok(Store { agent, pieces, authorization, host })
    }

    fn refused<B>(response: &ureq::http::Response<B>, doing: &str) -> String {
        match response.headers().get(REASON_HEADER).and_then(|value| value.to_str().ok()) {
            Some(reason) => reason.to_string(),
            None => format!("{doing} failed: {}", response.status().as_u16()),
        }
    }

    fn has(&self, hash: &str) -> Result<bool, String> {
        let mut request = self.agent.head(&format!("{}{}", self.pieces, hash)).config().timeout_global(Some(REQUEST_TIMEOUT)).build();
        if let Some(authorization) = &self.authorization {
            request = request.header("authorization", authorization);
        }
        if let Some(host) = &self.host {
            request = request.header("host", host);
        }
        let response = request.call().map_err(request_failure)?;
        let status = response.status().as_u16();
        if status == 404 {
            return Ok(false);
        }
        if !(200..300).contains(&status) {
            return Err(Store::refused(&response, "blob check"));
        }
        Ok(true)
    }

    fn put(&self, hash: &str, bytes: &[u8]) -> Result<(), String> {
        let mut request = self.agent.put(&format!("{}{}", self.pieces, hash)).config().timeout_global(Some(UPLOAD_TIMEOUT)).build();
        if let Some(authorization) = &self.authorization {
            request = request.header("authorization", authorization);
        }
        if let Some(host) = &self.host {
            request = request.header("host", host);
        }
        let mut response = request.send(bytes).map_err(request_failure)?;
        let status = response.status().as_u16();
        let _ = response.body_mut().read_to_vec();
        if !(200..300).contains(&status) {
            return Err(Store::refused(&response, "blob write"));
        }
        Ok(())
    }
}

#[derive(Default)]
struct Storing {
    outcome: Mutex<Option<Result<(), String>>>,
    settled: Condvar,
}

struct Pieces {
    store: Store,
    stored: Mutex<HashSet<String>>,
    storing: Mutex<HashMap<String, Arc<Storing>>>,
}

impl Pieces {
    fn keep(&self, hash: &str, bytes: &[u8]) -> Result<(), String> {
        if self.stored.lock().unwrap().contains(hash) {
            return Ok(());
        }
        let (slot, mine) = {
            let mut storing = self.storing.lock().unwrap();
            match storing.get(hash) {
                Some(slot) => (Arc::clone(slot), false),
                None => {
                    let slot = Arc::new(Storing::default());
                    storing.insert(hash.to_string(), Arc::clone(&slot));
                    (slot, true)
                }
            }
        };
        if mine {
            let outcome = match self.store.has(hash) {
                Ok(true) => Ok(()),
                Ok(false) => self.store.put(hash, bytes),
                Err(error) => Err(error),
            };
            if outcome.is_ok() {
                self.stored.lock().unwrap().insert(hash.to_string());
            }
            self.storing.lock().unwrap().remove(hash);
            *slot.outcome.lock().unwrap() = Some(outcome.clone());
            slot.settled.notify_all();
            return outcome;
        }
        let mut outcome = slot.outcome.lock().unwrap();
        while outcome.is_none() {
            outcome = slot.settled.wait(outcome).unwrap();
        }
        outcome.clone().unwrap()
    }

    fn chunks_of(&self, path: &Path, buffer: &mut Vec<u8>) -> Result<Vec<String>, Failure> {
        let mut file = File::open(path).map_err(Failure::io)?;
        let size = file.metadata().map_err(Failure::io)?.len() as usize;
        let mut chunks = Vec::new();
        let mut capacity = CHUNK_BYTES.min(size.saturating_add(1));
        loop {
            if buffer.len() < capacity {
                buffer.resize(capacity, 0);
            }
            let mut length = fill(&mut file, &mut buffer[..capacity], 0).map_err(Failure::io)?;
            if length == capacity && length < CHUNK_BYTES {
                capacity = CHUNK_BYTES;
                buffer.resize(capacity, 0);
                length = fill(&mut file, &mut buffer[..capacity], length).map_err(Failure::io)?;
            }
            if length == 0 {
                break;
            }
            let bytes = &buffer[..length];
            let hash = hex(&Sha256::digest(bytes));
            self.keep(&hash, bytes).map_err(Failure::Reason)?;
            chunks.push(hash);
            if length < CHUNK_BYTES {
                break;
            }
        }
        Ok(chunks)
    }
}

fn fill(file: &mut File, buffer: &mut [u8], from: usize) -> io::Result<usize> {
    let mut length = from;
    while length < buffer.len() {
        match file.read(&mut buffer[length..]) {
            Ok(0) => break,
            Ok(read) => length += read,
            Err(error) if error.kind() == ErrorKind::Interrupted => continue,
            Err(error) => return Err(error),
        }
    }
    Ok(length)
}

enum Scope {
    Legacy(HashMap<String, String>),
}

struct Rules {
    exclude: Option<HashSet<String>>,
    scope: Option<Scope>,
}

impl Rules {
    fn excluded(&self, path: &str) -> bool {
        let Some(excluded) = &self.exclude else { return false };
        if excluded.contains(path) {
            return true;
        }
        let levels: Vec<&str> = path.split('/').collect();
        excluded.contains(levels[0]) || (levels.len() > 1 && excluded.contains(&format!("{}/{}", levels[0], levels[1])))
    }

    fn scope(&self, path: &str) -> Option<String> {
        match &self.scope {
            None => None,
            Some(Scope::Legacy(visible)) => {
                let parts: Vec<&str> = path.split('/').collect();
                let top = parts[0];
                let part = |index: usize| parts.get(index).copied().filter(|part| !part.is_empty());
                if top == ".laterdog" {
                    if part(1) == Some("workspaces") {
                        if let Some(dog) = part(2) {
                            return Some(format!("{top}/workspaces/{dog}"));
                        }
                    }
                    if part(1) == Some("task-workspaces") {
                        if let (Some(dog), Some(thread)) = (part(2), part(3)) {
                            return Some(format!("{top}/task-workspaces/{dog}/{thread}"));
                        }
                    }
                    return None;
                }
                visible.get(top).cloned()
            }
        }
    }
}

#[derive(PartialEq)]
enum Kind {
    Dir,
    Link,
    File,
}

struct Listed {
    path: String,
    kind: Kind,
    mode: u32,
    mtime: f64,
    size: u64,
    target: Option<String>,
    hardlink: Option<String>,
}

impl Listed {
    fn head(&self) -> String {
        let mut text = format!("{{\"path\":{},\"mode\":{},\"mtimeMs\":{}", quoted(&self.path), self.mode, number(self.mtime));
        if let Some(hardlink) = &self.hardlink {
            text.push_str(&format!(",\"hardlink\":{}", quoted(hardlink)));
        }
        match self.kind {
            Kind::Dir => text.push_str(",\"type\":\"dir\""),
            Kind::Link => text.push_str(&format!(",\"type\":\"link\",\"target\":{}", quoted(self.target.as_deref().unwrap_or_default()))),
            Kind::File => text.push_str(&format!(",\"type\":\"file\",\"size\":{}", self.size)),
        }
        text
    }

    fn whole(&self) -> String {
        format!("{}}}", self.head())
    }

    fn saved(&self, stamp: &Option<String>, chunks: &str) -> String {
        let mut text = self.head();
        if let Some(stamp) = stamp {
            text.push_str(&format!(",\"stamp\":{}", quoted(stamp)));
        }
        text.push_str(&format!(",\"chunks\":{chunks}}}"));
        text
    }
}

fn quoted(text: &str) -> String {
    serde_json::to_string(text).unwrap_or_else(|_| "\"\"".into())
}

#[derive(Deserialize)]
struct Before<'a> {
    #[serde(borrow)]
    path: Cow<'a, str>,
    #[serde(rename = "type", borrow)]
    kind: Cow<'a, str>,
    mode: Option<f64>,
    #[serde(rename = "mtimeMs")]
    mtime: Option<f64>,
    size: Option<f64>,
    #[serde(borrow, default)]
    stamp: Option<Cow<'a, str>>,
    #[serde(borrow, default)]
    target: Option<Cow<'a, str>>,
    #[serde(borrow, default)]
    hardlink: Option<Cow<'a, str>>,
    #[serde(borrow, default)]
    chunks: Option<&'a RawValue>,
}

#[derive(Deserialize)]
struct Saved<'a> {
    #[serde(borrow)]
    entries: Vec<&'a RawValue>,
}

struct Walker<'a> {
    root: &'a Path,
    rules: &'a Rules,
    found: Vec<Listed>,
    links: HashMap<(String, u64, u64), String>,
}

impl<'a> Walker<'a> {
    fn relative(&self, path: &Path) -> String {
        path.strip_prefix(self.root).map(|relative| relative.to_string_lossy().into_owned()).unwrap_or_default()
    }

    fn walk(&mut self, directory: &Path) -> Result<(), String> {
        let names = match fs::read_dir(directory) {
            Ok(reader) => reader.filter_map(|entry| entry.ok()).map(|entry| entry.file_name().to_string_lossy().into_owned()).collect::<Vec<_>>(),
            Err(error) => {
                if self.rules.scope(&self.relative(directory)).is_some() {
                    return Err(error.to_string());
                }
                return Ok(());
            }
        };
        let mut names = names;
        names.sort_by(|left, right| js_order(left, right));
        let kept: Vec<String> = names
            .into_iter()
            .filter(|name| {
                let path = self.relative(&directory.join(name));
                !self.rules.excluded(&path) && (self.rules.scope(&path).is_some() || (!skipped(name, true) && !skipped_path(&path)))
            })
            .collect();
        let inspected = inspect_together(directory, &kept);
        for (name, inspected) in kept.iter().zip(inspected) {
            let path = directory.join(name);
            let relative = self.relative(&path);
            let scope = self.rules.scope(&relative);
            let Some((info, target)) = inspected else {
                if scope.is_some() {
                    return Err("Unable to verify a rolled back working folder entry".to_string());
                }
                continue;
            };
            let kind = info.file_type();
            if scope.is_none() && !kind.is_dir() && skipped(name, false) {
                continue;
            }
            let mtime = mtime_ms(&info);
            let mode = info.mode() & 0o7777;
            if kind.is_dir() {
                if scope.is_none() && held_lock(name) {
                    continue;
                }
                self.found.push(Listed { path: relative, kind: Kind::Dir, mode, mtime, size: 0, target: None, hardlink: None });
                self.walk(&path)?;
            } else if kind.is_symlink() {
                self.found.push(Listed { path: relative, kind: Kind::Link, mode, mtime, size: 0, target: Some(target.unwrap_or_default()), hardlink: None });
            } else if kind.is_file() {
                let mut hardlink = None;
                if let Some(scope) = scope.filter(|_| info.nlink() > 1) {
                    let key = (scope, info.dev(), info.ino());
                    match self.links.get(&key) {
                        Some(other) => hardlink = Some(other.clone()),
                        None => {
                            self.links.insert(key, relative.clone());
                        }
                    }
                }
                self.found.push(Listed { path: relative, kind: Kind::File, mode, mtime, size: info.size(), target: None, hardlink });
            } else if kind.is_fifo() || kind.is_socket() || kind.is_block_device() || kind.is_char_device() {
                continue;
            }
        }
        Ok(())
    }
}

fn inspect_one(path: &Path) -> Option<(fs::Metadata, Option<String>)> {
    let info = fs::symlink_metadata(path).ok()?;
    if info.file_type().is_symlink() {
        let target = fs::read_link(path).ok()?;
        return Some((info, Some(target.to_string_lossy().into_owned())));
    }
    Some((info, None))
}

fn inspect_together(directory: &Path, names: &[String]) -> Vec<Option<(fs::Metadata, Option<String>)>> {
    if names.len() < LISTING_PARALLEL {
        return names.iter().map(|name| inspect_one(&directory.join(name))).collect();
    }
    let next = AtomicUsize::new(0);
    let results: Vec<Mutex<Option<(fs::Metadata, Option<String>)>>> = names.iter().map(|_| Mutex::new(None)).collect();
    thread::scope(|scope| {
        for _ in 0..4 {
            scope.spawn(|| loop {
                let index = next.fetch_add(1, Ordering::Relaxed);
                if index >= names.len() {
                    break;
                }
                *results[index].lock().unwrap() = inspect_one(&directory.join(&names[index]));
            });
        }
    });
    results.into_iter().map(|slot| slot.into_inner().unwrap()).collect()
}

struct Waiting {
    index: usize,
    path: String,
    before: Option<usize>,
    database: bool,
    stamp: Option<String>,
}

enum Slot {
    Text(String),
    Before(usize),
}

struct Picking {
    next: usize,
    started: usize,
    deferred: usize,
    last_started: Option<String>,
    database_tickets: usize,
}

struct Outcome {
    uploaded: usize,
    unsaved: Vec<String>,
    unsaved_reason: Option<String>,
}

struct Caller {
    out: Mutex<io::Stdout>,
    clock: Mutex<Receiver<Value>>,
    copies: Mutex<Receiver<Value>>,
}

impl Caller {
    fn say(&self, value: Value) {
        let mut out = self.out.lock().unwrap();
        let _ = writeln!(out, "{value}");
        let _ = out.flush();
    }

    fn ask(&self, receiver: &Mutex<Receiver<Value>>, question: Value) -> Value {
        let answers = receiver.lock().unwrap();
        self.say(question);
        answers.recv().unwrap_or_else(|_| std::process::exit(1))
    }
}

struct Save<'a> {
    root: &'a Path,
    pieces: Pieces,
    order: Vec<Waiting>,
    slots: Vec<Mutex<Option<Slot>>>,
    listed: &'a [Listed],
    picking: Mutex<Picking>,
    database_turn: Mutex<usize>,
    database_moved: Condvar,
    big_reading: Mutex<usize>,
    big_moved: Condvar,
    big_buffers: Mutex<Vec<Vec<u8>>>,
    outcome: Mutex<Outcome>,
    deadline: Option<f64>,
    ask_clock: bool,
    databases: bool,
    caller: &'a Caller,
}

impl<'a> Save<'a> {

    fn late(&self) -> bool {
        if self.ask_clock {
            let now = self.caller.ask(&self.caller.clock, json!({ "clock": true })).get("now").and_then(Value::as_f64);
            return matches!((now, self.deadline), (Some(now), Some(deadline)) if now > deadline);
        }
        self.deadline.map(|deadline| now_ms() > deadline).unwrap_or(false)
    }

    fn cannot_save(&self, path: &str, reason: String) {
        let mut outcome = self.outcome.lock().unwrap();
        if outcome.unsaved.is_empty() {
            outcome.unsaved_reason = Some(reason);
        }
        outcome.unsaved.push(path.to_string());
    }

    fn fall_back(&self, item: &Waiting) {
        if let Some(before) = item.before {
            *self.slots[item.index].lock().unwrap() = Some(Slot::Before(before));
        }
    }

    fn hashed(&self, item: &Waiting, file: &Path, buffer: &mut Vec<u8>) -> bool {
        let big = self.listed[item.index].size > BIG_FILE_BYTES;
        let read = if big {
            let mut reading = self.big_reading.lock().unwrap();
            while *reading >= BIG_FILES_AT_ONCE {
                reading = self.big_moved.wait(reading).unwrap();
            }
            *reading += 1;
            drop(reading);
            let mut shared = self.big_buffers.lock().unwrap().pop().unwrap_or_default();
            let read = self.pieces.chunks_of(file, &mut shared);
            self.big_buffers.lock().unwrap().push(shared);
            *self.big_reading.lock().unwrap() -= 1;
            self.big_moved.notify_one();
            read
        } else {
            let read = self.pieces.chunks_of(file, buffer);
            if buffer.capacity() > BIG_FILE_BYTES as usize {
                *buffer = Vec::new();
            }
            read
        };
        match read {
            Ok(chunks) => {
                *self.slots[item.index].lock().unwrap() = Some(Slot::Text(self.listed[item.index].saved(&item.stamp, &json!(chunks).to_string())));
                self.outcome.lock().unwrap().uploaded += 1;
                true
            }
            Err(failure) => {
                self.fall_back(item);
                if let Some(reason) = failure.reason() {
                    self.cannot_save(&item.path, reason);
                }
                false
            }
        }
    }

    fn save_database(&self, item: &Waiting, ticket: usize, buffer: &mut Vec<u8>) {
        let mut turn = self.database_turn.lock().unwrap();
        while *turn != ticket {
            turn = self.database_moved.wait(turn).unwrap();
        }
        drop(turn);
        let answer = self.caller.ask(&self.caller.copies, json!({ "copy": item.index, "path": item.path, "size": self.listed[item.index].size }));
        if let Some(file) = answer.get("file").and_then(Value::as_str) {
            let ok = self.hashed(item, Path::new(file), buffer);
            self.caller.say(json!({ "hashed": item.index, "ok": ok }));
        } else {
            self.fall_back(item);
            if let Some(reason) = answer.get("reason").and_then(Value::as_str) {
                self.cannot_save(&item.path, reason.chars().take(120).collect());
            }
        }
        *self.database_turn.lock().unwrap() += 1;
        self.database_moved.notify_all();
    }

    fn work(&self) {
        let mut buffer = Vec::new();
        loop {
            let (item, ticket) = {
                let mut picking = self.picking.lock().unwrap();
                if picking.next >= self.order.len() {
                    return;
                }
                let item = &self.order[picking.next];
                picking.next += 1;
                if self.late() && picking.started > 0 {
                    self.fall_back(item);
                    picking.deferred += 1;
                    continue;
                }
                picking.started += 1;
                picking.last_started = Some(item.path.clone());
                let ticket = if item.database && self.databases {
                    picking.database_tickets += 1;
                    Some(picking.database_tickets - 1)
                } else {
                    None
                };
                (item, ticket)
            };
            match ticket {
                Some(ticket) => self.save_database(item, ticket, &mut buffer),
                None => {
                    self.hashed(item, &self.root.join(&item.path), &mut buffer);
                }
            }
        }
    }
}

fn database_stamp(path: &Path, size: u64, mtime: f64) -> String {
    let mut wal = path.as_os_str().to_owned();
    wal.push("-wal");
    match fs::symlink_metadata(PathBuf::from(wal)) {
        Ok(info) => format!("{size}:{}:{}:{}", mtime as i64, info.size(), mtime_ms(&info) as i64),
        Err(_) => format!("{size}:{}:0:0", mtime as i64),
    }
}

fn peak_memory() -> u64 {
    fs::read_to_string("/proc/self/status")
        .ok()
        .and_then(|status| status.lines().find(|line| line.starts_with("VmHWM:")).and_then(|line| line.split_whitespace().nth(1)?.parse::<u64>().ok()))
        .map(|kilobytes| kilobytes * 1024)
        .unwrap_or(0)
}

fn cpu_ms() -> u64 {
    let mut usage: libc::rusage = unsafe { std::mem::zeroed() };
    if unsafe { libc::getrusage(libc::RUSAGE_SELF, &mut usage) } != 0 {
        return 0;
    }
    let millis = |time: libc::timeval| time.tv_sec as u64 * 1000 + time.tv_usec as u64 / 1000;
    millis(usage.ru_utime) + millis(usage.ru_stime)
}

fn fail(message: String) -> ! {
    println!("{}", json!({ "error": message }));
    std::process::exit(2)
}

fn refuse(message: String) -> ! {
    println!("{}", json!({ "error": message, "refused": true }));
    std::process::exit(1)
}

fn listen(clock: Sender<Value>, copies: Sender<Value>) {
    thread::spawn(move || {
        for line in io::stdin().lock().lines() {
            let Ok(line) = line else { break };
            let Ok(message) = serde_json::from_str::<Value>(&line) else { continue };
            if message.get("now").is_some() {
                let _ = clock.send(message);
            } else if message.get("copied").is_some() {
                let _ = copies.send(message);
            }
        }
        std::process::exit(1)
    });
}

fn main() {
    unsafe {
        libc::signal(libc::SIGTERM, libc::SIG_IGN);
        libc::signal(libc::SIGINT, libc::SIG_IGN);
    }
    let path = std::env::args().nth(1).unwrap_or_else(|| {
        eprintln!("usage: laterdog-save <request.json>");
        std::process::exit(2)
    });
    let request: Value = fs::read(&path).map_err(|error| error.to_string()).and_then(|bytes| serde_json::from_slice(&bytes).map_err(|error| error.to_string())).unwrap_or_else(|error| fail(format!("unreadable request: {error}")));
    let text = |key: &str| request.get(key).and_then(Value::as_str).map(str::to_string);
    let root = PathBuf::from(text("root").unwrap_or_else(|| fail("the request names no root".into())));
    let output = text("output").unwrap_or_else(|| fail("the request names no output".into()));
    let parallel = request.get("parallel").and_then(Value::as_u64).unwrap_or(8).max(1) as usize;
    let rules = Rules {
        exclude: request.get("exclude").and_then(Value::as_array).map(|paths| paths.iter().filter_map(|path| path.as_str().map(str::to_string)).collect()),
        scope: request.get("scope").and_then(Value::as_object).map(|scope| Scope::Legacy(scope.iter().filter_map(|(key, value)| Some((key.clone(), value.as_str()?.to_string()))).collect())),
    };
    let previous_bytes: Option<Vec<u8>> = text("previous").map(|file| fs::read(&file).unwrap_or_else(|error| fail(format!("unreadable previous save: {error}"))));
    let previous_raw: Vec<&RawValue> = match &previous_bytes {
        None => Vec::new(),
        Some(bytes) if bytes.iter().find(|byte| !byte.is_ascii_whitespace()) == Some(&b'[') => serde_json::from_slice(bytes).unwrap_or_else(|error| fail(format!("unreadable previous save: {error}"))),
        Some(bytes) => serde_json::from_slice::<Saved>(bytes).unwrap_or_else(|error| fail(format!("unreadable previous save: {error}"))).entries,
    };
    let befores: Vec<Before> = previous_raw.iter().map(|raw| serde_json::from_str(raw.get()).unwrap_or_else(|error| fail(format!("unreadable previous save entry: {error}")))).collect();
    let mut known: HashMap<&str, usize> = HashMap::new();
    let mut stored = HashSet::new();
    for (index, before) in befores.iter().enumerate() {
        if before.kind != "file" {
            continue;
        }
        known.insert(before.path.as_ref(), index);
        if let Some(chunks) = before.chunks {
            for hash in serde_json::from_str::<Vec<Cow<str>>>(chunks.get()).unwrap_or_default() {
                stored.insert(hash.into_owned());
            }
        }
    }
    let store = Store::from_environment(parallel).unwrap_or_else(|error| fail(error));
    let (clock_sender, clock_receiver) = channel();
    let (copy_sender, copy_receiver) = channel();
    listen(clock_sender, copy_sender);
    let caller = Caller { out: Mutex::new(io::stdout()), clock: Mutex::new(clock_receiver), copies: Mutex::new(copy_receiver) };
    let mut walker = Walker { root: &root, rules: &rules, found: Vec::new(), links: HashMap::new() };
    if let Err(error) = walker.walk(&root) {
        refuse(error);
    }
    let listed = walker.found;
    caller.say(json!({ "listed": listed.len() }));
    let mut slots = Vec::with_capacity(listed.len());
    let mut waiting = Vec::new();
    for (index, item) in listed.iter().enumerate() {
        if item.kind != Kind::File {
            slots.push(Mutex::new(Some(Slot::Text(item.whole()))));
            continue;
        }
        let before = known.get(item.path.as_str()).copied();
        let database = rules.scope(&item.path).is_none() && is_database(&item.path);
        let stamp = database.then(|| database_stamp(&root.join(&item.path), item.size, item.mtime));
        if let Some(found) = before.map(|index| &befores[index]) {
            if found.size == Some(item.size as f64) && found.mtime == Some(item.mtime) && found.stamp.as_deref() == stamp.as_deref() {
                let chunks = found.chunks.map(|chunks| chunks.get()).unwrap_or("[]");
                slots.push(Mutex::new(Some(Slot::Text(item.saved(&stamp, chunks)))));
                continue;
            }
        }
        slots.push(Mutex::new(None));
        waiting.push(Waiting { index, path: item.path.clone(), before, database, stamp });
    }
    if let Some(resume_after) = text("resumeAfter") {
        if let Some(start) = waiting.iter().position(|item| walk_order(&item.path, &resume_after) == Order::Greater) {
            if start > 0 {
                waiting.rotate_left(start);
            }
        }
    }
    let workers = parallel.min(waiting.len()).max(1);
    let save = Save {
        root: &root,
        pieces: Pieces { store, stored: Mutex::new(stored), storing: Mutex::new(HashMap::new()) },
        order: waiting,
        slots,
        listed: &listed,
        picking: Mutex::new(Picking { next: 0, started: 0, deferred: 0, last_started: None, database_tickets: 0 }),
        database_turn: Mutex::new(0),
        database_moved: Condvar::new(),
        big_reading: Mutex::new(0),
        big_moved: Condvar::new(),
        big_buffers: Mutex::new(Vec::new()),
        outcome: Mutex::new(Outcome { uploaded: 0, unsaved: Vec::new(), unsaved_reason: None }),
        deadline: request.get("deadline").and_then(Value::as_f64),
        ask_clock: request.get("clock").and_then(Value::as_str) == Some("ask"),
        databases: request.get("databases").and_then(Value::as_bool).unwrap_or(false),
        caller: &caller,
    };
    thread::scope(|scope| {
        for _ in 0..workers {
            scope.spawn(|| save.work());
        }
    });
    let slots: Vec<(usize, Option<Slot>)> = save.slots.into_iter().map(|slot| slot.into_inner().unwrap()).enumerate().collect();
    let kept: Vec<(usize, &Slot)> = slots.iter().filter_map(|(index, slot)| slot.as_ref().map(|slot| (*index, slot))).collect();
    let same_shape = previous_bytes.is_some()
        && kept.len() == befores.len()
        && kept.iter().zip(befores.iter()).all(|((index, slot), before)| match slot {
            Slot::Before(other) => {
                let other = &befores[*other];
                other.path == before.path && other.kind == before.kind && other.mode == before.mode && other.target == before.target && other.hardlink == before.hardlink
            }
            Slot::Text(_) => {
                let item = &listed[*index];
                let kind = match item.kind {
                    Kind::Dir => "dir",
                    Kind::Link => "link",
                    Kind::File => "file",
                };
                item.path == before.path && kind == before.kind && Some(item.mode as f64) == before.mode && item.target.as_deref() == before.target.as_deref() && item.hardlink.as_deref() == before.hardlink.as_deref()
            }
        });
    let written = File::create(&output).and_then(|file| {
        let mut writer = io::BufWriter::new(file);
        writer.write_all(b"[")?;
        for (position, (_, slot)) in kept.iter().enumerate() {
            if position > 0 {
                writer.write_all(b",")?;
            }
            match slot {
                Slot::Text(text) => writer.write_all(text.as_bytes())?,
                Slot::Before(index) => writer.write_all(previous_raw[*index].get().as_bytes())?,
            }
        }
        writer.write_all(b"]")?;
        writer.flush()
    });
    if let Err(error) = written {
        fail(format!("could not write the listing: {error}"));
    }
    let picking = save.picking.into_inner().unwrap();
    let outcome = save.outcome.into_inner().unwrap();
    caller.say(json!({
        "finished": true,
        "entries": kept.len(),
        "sameShape": same_shape,
        "uploaded": outcome.uploaded,
        "unsaved": outcome.unsaved,
        "unsavedReason": outcome.unsaved_reason,
        "deferred": picking.deferred,
        "lastStarted": picking.last_started,
        "peakMemoryBytes": peak_memory(),
        "cpuMs": cpu_ms(),
    }));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn orders_names_as_javascript_does() {
        let mut names = vec!["b", "a-b.md", "a", "\u{ff5e}", "\u{1f600}", "B"];
        names.sort_by(|left, right| js_order(left, right));
        assert_eq!(names, vec!["B", "a", "a-b.md", "b", "\u{1f600}", "\u{ff5e}"]);
    }

    #[test]
    fn carries_on_folder_by_folder() {
        let mut listed = vec!["b.md", "a-b.md", "a/c/d.md", "a/b.md", "a"];
        listed.sort_by(|left, right| walk_order(left, right));
        assert_eq!(listed, vec!["a", "a/b.md", "a/c/d.md", "a-b.md", "b.md"]);
    }

    #[test]
    fn skips_logs_caches_and_held_locks_by_name() {
        assert!(skipped("node_modules", true));
        assert!(skipped("messages.db-wal", false));
        assert!(!skipped("memory-wal", true));
        assert!(skipped(".laterdog-restoring-1-a", false));
        assert!(skipped_path(".local/share/pnpm/store"));
        assert!(!skipped_path(".local/share/pnpmx"));
        assert!(held_lock("claude.lock"));
    }

    #[test]
    fn writes_whole_millisecond_times_as_integers() {
        assert_eq!(number(1_795_931_815_329.0).to_string(), "1795931815329");
        assert_eq!(number(0.5).to_string(), "0.5");
    }

    #[test]
    fn finds_the_legacy_scope_of_a_path() {
        let rules = Rules { exclude: None, scope: Some(Scope::Legacy(HashMap::from([("site".to_string(), "project-1".to_string())]))) };
        assert_eq!(rules.scope(".laterdog/workspaces/dog/a.md").as_deref(), Some(".laterdog/workspaces/dog"));
        assert_eq!(rules.scope(".laterdog/task-workspaces/dog/thread/x").as_deref(), Some(".laterdog/task-workspaces/dog/thread"));
        assert_eq!(rules.scope(".laterdog/task-workspaces/dog").as_deref(), None);
        assert_eq!(rules.scope("site/index.html").as_deref(), Some("project-1"));
        assert_eq!(rules.scope("other").as_deref(), None);
    }

    #[test]
    fn keeps_mounted_folders_and_their_children_out() {
        let rules = Rules { exclude: Some(HashSet::from([".laterdog/workspaces".to_string(), "site".to_string()])), scope: None };
        assert!(rules.excluded(".laterdog/workspaces"));
        assert!(rules.excluded(".laterdog/workspaces/dog/a"));
        assert!(rules.excluded("site/a/b"));
        assert!(!rules.excluded(".laterdog/messages.db"));
    }
}
