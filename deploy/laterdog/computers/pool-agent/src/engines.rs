use crate::memory;
use crate::net;
use crate::policy::{self, EngineLoad, HostLoad, Limits};
use crate::replay::{Numbered, Replay};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use std::ffi::CString;
use std::fs;
use std::io::{ErrorKind, Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::fs::{symlink, PermissionsExt};
use std::os::unix::process::CommandExt;
use std::path::{Component, Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{channel, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

pub const FIRST_UID: u32 = 20000;
const MIB: u64 = 1024 * 1024;
const SCRATCH_ROUNDS: u64 = 5;
const MAX_ARGS: usize = 64;
const MAX_ENV: usize = 64;
const RESERVED_ENV: [&str; 7] = ["HOME", "PATH", "SHELL", "TMPDIR", "USER", "LOGNAME", "PWD"];
const EVICTIONS_KEPT: usize = 50;

#[derive(Clone)]
pub struct Config {
    pub root: PathBuf,
    pub engine_root: String,
    pub shell_dir: PathBuf,
    pub limits: Limits,
    pub scratch_bytes: u64,
    pub disk_floor_bytes: u64,
    pub command_seconds: u64,
    pub command_bytes: u64,
    pub max_engines: u32,
    pub buffer_bytes: usize,
    pub cut_ms: u64,
    pub keep_chat_bytes: u64,
    pub keep_total_bytes: u64,
}

pub enum Frame {
    Out(u64, u8, Vec<u8>),
    Exit(i32),
    Closed(String),
}

pub struct Input {
    pub pipe: Option<ChildStdin>,
    pub seq: u64,
}

pub type Stdin = Arc<Mutex<Input>>;

pub enum Wrote {
    Written(u64),
    Duplicate(u64),
    Gap(u64),
    Failed,
}

pub fn write_input(stdin: &Stdin, seq: Option<u64>, bytes: &[u8]) -> Wrote {
    let mut input = stdin.lock().unwrap();
    if let Some(seq) = seq {
        if seq <= input.seq {
            return Wrote::Duplicate(input.seq);
        }
        if seq != input.seq + 1 {
            return Wrote::Gap(input.seq);
        }
    }
    let written = input.pipe.as_mut().is_some_and(|pipe| pipe.write_all(bytes).and_then(|_| pipe.flush()).is_ok());
    if !written {
        return Wrote::Failed;
    }
    if let Some(seq) = seq {
        input.seq = seq;
    }
    Wrote::Written(input.seq)
}

struct Engine {
    slot: u32,
    pid: u32,
    child: Child,
    stdin: Stdin,
    started_ms: u64,
    start_took_ms: u64,
    last_used_ms: u64,
    attached: Option<(u64, Sender<Frame>)>,
    resting: bool,
    replay: Replay,
    handed: u64,
    memory: u64,
    scratch: u64,
    stopping: Vec<i32>,
    reuses: u64,
    output_closed: u8,
    exited_ms: Option<u64>,
    keep: bool,
}

pub struct Pool {
    config: Config,
    engines: HashMap<String, Engine>,
    evictions: VecDeque<Value>,
    host: HostLoad,
    next_attach: u64,
    started: Instant,
    cpu_sample: (Instant, u64),
    cpu_share: f64,
    streams: Streams,
    kept: HashMap<String, Kept>,
    keeping: Keeping,
    pub networks: bool,
    ready_networks: HashSet<u32>,
}

struct Kept {
    slot: u32,
    at: u64,
    bytes: u64,
}

#[derive(Default)]
struct Keeping {
    kept: u64,
    returned: u64,
    dropped: u64,
}

const KEPT_REASONS: [&str; 4] = ["idle", "closed", "exited", "memory"];
pub const KEEP_ENV: &str = "LATERDOG_ENGINE_KEEP";

#[derive(Default)]
struct Streams {
    attaches: u64,
    resumed: u64,
    replayed: u64,
    missed: u64,
    cuts: u64,
}

pub type Shared = Arc<Mutex<Pool>>;

pub enum OpenError {
    Invalid(String),
    Full(String),
    Failed(String),
}

pub struct Attached {
    pub id: u64,
    pub frames: Receiver<Frame>,
    pub stdin: Stdin,
    pub replay: Vec<Numbered>,
    pub missed: u64,
    pub engine: String,
    pub input: u64,
    pub cut_ms: u64,
}

pub fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |elapsed| elapsed.as_millis() as u64)
}

pub fn valid_chat(chat: &str) -> bool {
    !chat.is_empty() && chat.len() <= 96 && chat.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_' || byte == b'.') && !chat.starts_with('.')
}

pub fn valid_command(command: &[String], engine_root: &str) -> Result<(), String> {
    let Some(program) = command.first() else { return Err("command must name the engine to start.".into()) };
    if command.len() > MAX_ARGS || command.iter().any(|arg| arg.contains('\0') || arg.len() > 16 * 1024) {
        return Err(format!("command takes at most {MAX_ARGS} arguments of printable text."));
    }
    let path = Path::new(program);
    let inside = path.starts_with(engine_root) && path.components().all(|part| !matches!(part, Component::ParentDir | Component::CurDir));
    if !inside {
        return Err(format!("command must start an engine installed under {engine_root}."));
    }
    Ok(())
}

pub fn valid_env(env: &[(String, String)]) -> Result<(), String> {
    if env.len() > MAX_ENV {
        return Err(format!("env takes at most {MAX_ENV} entries."));
    }
    for (name, value) in env {
        let well_formed = !name.is_empty()
            && name.bytes().next().is_some_and(|byte| byte.is_ascii_uppercase() || byte == b'_')
            && name.bytes().all(|byte| byte.is_ascii_uppercase() || byte.is_ascii_digit() || byte == b'_');
        if !well_formed || RESERVED_ENV.contains(&name.as_str()) || name.starts_with("LATERDOG_POOL_") || value.contains('\0') {
            return Err(format!("{name} cannot be set for an engine."));
        }
    }
    Ok(())
}

fn uid_of(slot: u32) -> u32 {
    FIRST_UID + slot
}

impl Pool {
    pub fn new(config: Config) -> Pool {
        Pool { config, engines: HashMap::new(), evictions: VecDeque::new(), host: memory::host(), next_attach: 1, started: Instant::now(), cpu_sample: (Instant::now(), memory::cpu().0), cpu_share: 0.0, streams: Streams::default(), kept: HashMap::new(), keeping: Keeping::default(), networks: false, ready_networks: HashSet::new() }
    }

    fn slot_dir(&self, slot: u32) -> PathBuf {
        self.config.root.join(format!("slot-{slot}"))
    }

    fn loads(&self) -> Vec<EngineLoad> {
        self.engines
            .iter()
            .map(|(chat, engine)| EngineLoad { chat: chat.clone(), attached: engine.attached.is_some(), resting: engine.resting, last_used_ms: engine.last_used_ms, memory: engine.memory })
            .collect()
    }

    fn take_slot(&mut self, chat: &str) -> Option<(u32, bool)> {
        let busy: Vec<u32> = self.engines.values().map(|engine| engine.slot).collect();
        if let Some(kept) = self.kept.remove(chat) {
            if !busy.contains(&kept.slot) {
                self.keeping.returned += 1;
                return Some((kept.slot, true));
            }
            self.drop_kept_dir(kept.slot);
        }
        let free: Vec<u32> = (1..=self.config.max_engines).filter(|slot| !busy.contains(slot)).collect();
        if let Some(slot) = free.iter().find(|slot| self.kept.values().all(|kept| kept.slot != **slot)) {
            return Some((*slot, false));
        }
        let oldest = self.kept.iter().filter(|(_, kept)| free.contains(&kept.slot)).min_by_key(|(_, kept)| kept.at).map(|(other, kept)| (other.clone(), kept.slot))?;
        self.kept.remove(&oldest.0);
        self.keeping.dropped += 1;
        Some((oldest.1, false))
    }

    fn drop_kept_dir(&mut self, slot: u32) {
        self.keeping.dropped += 1;
        let _ = fs::remove_dir_all(self.slot_dir(slot));
    }

    fn keep(&mut self, chat: &str, slot: u32, reason: &str) -> bool {
        if !KEPT_REASONS.contains(&reason) || self.config.keep_chat_bytes == 0 {
            return false;
        }
        let bytes = memory::dir_bytes(&self.slot_dir(slot));
        if bytes > self.config.keep_chat_bytes {
            return false;
        }
        self.kept.insert(chat.to_string(), Kept { slot, at: now_ms(), bytes });
        self.keeping.kept += 1;
        while self.kept.values().map(|kept| kept.bytes).sum::<u64>() > self.config.keep_total_bytes {
            let Some(oldest) = self.kept.iter().min_by_key(|(_, kept)| kept.at).map(|(other, _)| other.clone()) else { break };
            if let Some(gone) = self.kept.remove(&oldest) {
                self.drop_kept_dir(gone.slot);
            }
        }
        self.kept.contains_key(chat)
    }

    fn engine_env(&self, slot: u32, extra: &[(String, String)]) -> Vec<(String, String)> {
        let dir = self.slot_dir(slot);
        let shell = self.config.shell_dir.join("bash");
        let mut env: Vec<(String, String)> = vec![
            ("HOME".into(), dir.join("home").display().to_string()),
            ("TMPDIR".into(), dir.join("tmp").display().to_string()),
            ("PATH".into(), format!("{}:/usr/local/bin:/usr/bin:/bin", self.config.shell_dir.display())),
            ("SHELL".into(), shell.display().to_string()),
            ("USER".into(), format!("laterdog-chat-{slot}")),
            ("LOGNAME".into(), format!("laterdog-chat-{slot}")),
            ("LANG".into(), "C.UTF-8".into()),
            ("LATERDOG_POOL_COMMAND_SECONDS".into(), self.config.command_seconds.to_string()),
            ("LATERDOG_POOL_COMMAND_BYTES".into(), self.config.command_bytes.to_string()),
            ("LATERDOG_POOL_SCRATCH".into(), dir.display().to_string()),
            ("LATERDOG_POOL_SCRATCH_BYTES".into(), self.config.scratch_bytes.to_string()),
            ("BASH_DEFAULT_TIMEOUT_MS".into(), (self.config.command_seconds * 1000).to_string()),
            ("BASH_MAX_TIMEOUT_MS".into(), (self.config.command_seconds * 1000).to_string()),
            ("PIP_NO_INDEX".into(), "1".into()),
            ("PIP_DISABLE_PIP_VERSION_CHECK".into(), "1".into()),
            ("npm_config_offline".into(), "true".into()),
            ("npm_config_update_notifier".into(), "false".into()),
        ];
        for (name, value) in extra {
            env.retain(|(existing, _)| existing != name);
            env.push((name.clone(), value.clone()));
        }
        env
    }

    fn prepare_slot(&self, slot: u32, kept: bool) -> Result<PathBuf, String> {
        let uid = uid_of(slot);
        let dir = self.slot_dir(slot);
        if !kept {
            let _ = fs::remove_dir_all(&dir);
        }
        for part in ["home", "work", "tmp"] {
            fs::create_dir_all(dir.join(part)).map_err(|error| format!("could not make the scratch folder: {error}"))?;
        }
        if unsafe { libc::geteuid() } == 0 {
            ensure_user(slot)?;
            for path in [dir.clone(), dir.join("home"), dir.join("work"), dir.join("tmp")] {
                let c = CString::new(path.as_os_str().as_encoded_bytes()).map_err(|_| "bad path".to_string())?;
                unsafe { libc::chown(c.as_ptr(), uid, uid) };
            }
        }
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).map_err(|error| error.to_string())?;
        Ok(dir)
    }

    fn spawn(&mut self, shared: &Shared, chat: &str, command: &[String], env: &[(String, String)]) -> Result<bool, OpenError> {
        let (slot, kept) = self.take_slot(chat).ok_or_else(|| OpenError::Full(format!("the host already runs {} engines.", self.config.max_engines)))?;
        let dir = self.prepare_slot(slot, kept).map_err(OpenError::Failed)?;
        let uid = uid_of(slot);
        let as_root = unsafe { libc::geteuid() } == 0;
        let file_limit = self.config.scratch_bytes;
        let began = Instant::now();
        let network = if as_root {
            if !self.networks {
                return Err(OpenError::Failed("the chats' own networks are not ready on this host.".into()));
            }
            let file = match self.ready_networks.contains(&slot).then(|| net::open_slot(slot)).and_then(Result::ok) {
                Some(file) => file,
                None => net::prepare_slot(slot).map_err(OpenError::Failed)?,
            };
            self.ready_networks.insert(slot);
            Some(file)
        } else {
            None
        };
        let network_fd = network.as_ref().map(|file| file.as_raw_fd());
        let mut process = Command::new(&command[0]);
        process
            .args(&command[1..])
            .env_clear()
            .envs(self.engine_env(slot, env))
            .current_dir(dir.join("work"))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        unsafe {
            process.pre_exec(move || {
                libc::setsid();
                #[cfg(target_os = "linux")]
                libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL);
                let limit = libc::rlimit { rlim_cur: file_limit, rlim_max: file_limit };
                libc::setrlimit(libc::RLIMIT_FSIZE, &limit);
                #[cfg(target_os = "linux")]
                if let Some(fd) = network_fd {
                    if libc::setns(fd, libc::CLONE_NEWNET) != 0 {
                        return Err(std::io::Error::last_os_error());
                    }
                }
                #[cfg(not(target_os = "linux"))]
                let _ = network_fd;
                if as_root && (libc::setgroups(0, std::ptr::null()) != 0 || libc::setgid(uid) != 0 || libc::setuid(uid) != 0) {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
        let mut child = process.spawn().map_err(|error| OpenError::Failed(format!("the engine did not start: {error}")))?;
        let pid = child.id();
        let stdout = child.stdout.take();
        let stderr = child.stderr.take();
        let stdin: Stdin = Arc::new(Mutex::new(Input { pipe: child.stdin.take(), seq: 0 }));
        let now = now_ms();
        self.engines.insert(
            chat.to_string(),
            Engine {
                slot,
                pid,
                child,
                stdin,
                started_ms: now,
                start_took_ms: began.elapsed().as_millis() as u64,
                last_used_ms: now,
                attached: None,
                resting: false,
                replay: Replay::new(self.config.buffer_bytes),
                handed: 0,
                memory: 0,
                scratch: 0,
                stopping: Vec::new(),
                reuses: 0,
                output_closed: 0,
                exited_ms: None,
                keep: env.iter().any(|(name, value)| name == KEEP_ENV && value == "1"),
            },
        );
        if let Some(out) = stdout {
            read_into(shared.clone(), chat.to_string(), pid, 1, out);
        }
        if let Some(err) = stderr {
            read_into(shared.clone(), chat.to_string(), pid, 2, err);
        }
        Ok(kept)
    }

    pub fn stop(&mut self, chat: &str, reason: &str) {
        let Some(mut engine) = self.engines.remove(chat) else { return };
        kill_uid(uid_of(engine.slot), engine.pid);
        let code = engine.child.wait().ok().and_then(|status| status.code());
        if let Some((_, sink)) = engine.attached.take() {
            let _ = sink.send(if reason == "exited" { Frame::Exit(code.unwrap_or(-1)) } else { Frame::Closed(reason.to_string()) });
        }
        let kept = engine.keep && self.keep(chat, engine.slot, reason);
        if !kept {
            let _ = fs::remove_dir_all(self.slot_dir(engine.slot));
        }
        let now = now_ms();
        self.evictions.push_back(json!({
            "chat": chat,
            "reason": reason,
            "at": now,
            "memoryBytes": engine.memory,
            "warmMs": now.saturating_sub(engine.started_ms),
            "idleMs": now.saturating_sub(engine.last_used_ms),
            "reuses": engine.reuses,
            "kept": kept,
        }));
        while self.evictions.len() > EVICTIONS_KEPT {
            self.evictions.pop_front();
        }
        eprintln!("laterdog pool: closed {chat} ({reason}, {} MB, scratch {} MB)", engine.memory / MIB, engine.scratch / MIB);
    }

    pub fn status(&self) -> Value {
        let now = now_ms();
        let mut engines: Vec<Value> = self
            .engines
            .iter()
            .map(|(chat, engine)| {
                json!({
                    "chat": chat,
                    "pid": engine.pid,
                    "slot": engine.slot,
                    "attached": engine.attached.is_some(),
                    "resting": engine.resting,
                    "startedAt": engine.started_ms,
                    "startMs": engine.start_took_ms,
                    "lastUsedAt": engine.last_used_ms,
                    "idleMs": if engine.attached.is_some() { 0 } else { now.saturating_sub(engine.last_used_ms) },
                    "memoryBytes": engine.memory,
                    "scratchBytes": engine.scratch,
                    "reuses": engine.reuses,
                    "bufferedBytes": engine.replay.bytes(),
                    "lastFrame": engine.replay.last(),
                    "confirmedFrame": engine.replay.acked(),
                    "droppedFrames": engine.replay.unconfirmed_dropped,
                })
            })
            .collect();
        engines.sort_by_key(|engine| engine["startedAt"].as_u64());
        let loads = self.loads();
        json!({
            "host": {
                "limitBytes": self.host.limit,
                "usedBytes": self.host.used,
                "budgetBytes": policy::budget(self.host, self.config.limits),
                "estimateBytes": policy::estimate(&loads, self.config.limits),
                "maxEngines": self.config.max_engines,
                "idleMs": self.config.limits.idle_ms,
                "cpuShare": (self.cpu_share * 1000.0).round() / 1000.0,
            },
            "agent": { "residentBytes": memory::self_resident(), "uptimeMs": self.started.elapsed().as_millis() as u64, "version": env!("CARGO_PKG_VERSION") },
            "streams": {
                "attaches": self.streams.attaches,
                "resumed": self.streams.resumed,
                "replayedFrames": self.streams.replayed,
                "missedFrames": self.streams.missed,
                "cuts": self.streams.cuts,
                "cutSeconds": self.config.cut_ms / 1000,
            },
            "engines": engines,
            "kept": {
                "chats": self.kept.len(),
                "bytes": self.kept.values().map(|kept| kept.bytes).sum::<u64>(),
                "limitBytes": self.config.keep_total_bytes,
                "kept": self.keeping.kept,
                "returned": self.keeping.returned,
                "dropped": self.keeping.dropped,
            },
            "evictions": self.evictions.iter().cloned().collect::<Vec<Value>>(),
        })
    }

    fn engine_view(&self, chat: &str, warm: bool, kept: bool, evicted: &[String]) -> Value {
        let engine = &self.engines[chat];
        json!({ "chat": chat, "warm": warm, "kept": kept, "pid": engine.pid, "slot": engine.slot, "startMs": engine.start_took_ms, "memoryBytes": engine.memory, "reuses": engine.reuses, "evicted": evicted })
    }

    fn refresh_memory(&mut self) {
        let usage = memory::by_uid();
        for engine in self.engines.values_mut() {
            engine.memory = usage.get(&uid_of(engine.slot)).map_or(0, |found| found.bytes);
        }
        self.host = memory::host();
        let (used, cpus) = memory::cpu();
        let (at, before) = self.cpu_sample;
        let elapsed = at.elapsed().as_micros() as f64;
        if elapsed >= 20_000_000.0 {
            self.cpu_share = (used.saturating_sub(before) as f64 / (elapsed * cpus.max(0.01))).clamp(0.0, 1.0);
            self.cpu_sample = (Instant::now(), used);
        }
    }
}

fn ensure_user(slot: u32) -> Result<(), String> {
    let uid = uid_of(slot);
    let passwd = fs::read_to_string("/etc/passwd").unwrap_or_default();
    if passwd.lines().any(|line| line.split(':').nth(2) == Some(&uid.to_string())) {
        return Ok(());
    }
    let name = format!("laterdog-chat-{slot}");
    let status = Command::new("useradd")
        .args(["--uid", &uid.to_string(), "--user-group", "--no-create-home", "--home-dir", &format!("/pool/slot-{slot}/home"), "--shell", "/bin/bash", &name])
        .status()
        .map_err(|error| format!("useradd failed: {error}"))?;
    if status.success() { Ok(()) } else { Err(format!("useradd {name} exited with {status}")) }
}

fn kill_uid(uid: u32, root: u32) {
    unsafe { libc::kill(-(root as i32), libc::SIGKILL) };
    if uid < FIRST_UID {
        return;
    }
    for _ in 0..3 {
        let usage = memory::by_uid();
        let Some(found) = usage.get(&uid) else { return };
        for pid in &found.pids {
            unsafe { libc::kill(*pid, libc::SIGKILL) };
        }
        thread::sleep(Duration::from_millis(50));
    }
}

fn read_into(shared: Shared, chat: String, pid: u32, channel: u8, mut source: impl Read + Send + 'static) {
    thread::spawn(move || {
        let mut chunk = vec![0u8; 64 * 1024];
        loop {
            let read = match source.read(&mut chunk) {
                Ok(0) => break,
                Ok(read) => read,
                Err(error) if error.kind() == ErrorKind::Interrupted => continue,
                Err(_) => break,
            };
            let mut pool = shared.lock().unwrap();
            let Some(engine) = pool.engines.get_mut(&chat).filter(|engine| engine.pid == pid) else { break };
            let bytes = &chunk[..read];
            let seq = engine.replay.push(channel, bytes);
            let delivered = engine.attached.as_ref().is_some_and(|(_, sink)| sink.send(Frame::Out(seq, channel, bytes.to_vec())).is_ok());
            if delivered {
                engine.handed = seq;
            } else if engine.attached.take().is_some() {
                engine.resting = false;
                engine.last_used_ms = now_ms();
            }
        }
        if let Some(engine) = shared.lock().unwrap().engines.get_mut(&chat).filter(|engine| engine.pid == pid) {
            engine.output_closed += 1;
        }
    });
}

pub fn open(shared: &Shared, chat: &str, command: &[String], env: &[(String, String)]) -> Result<(u16, Value), OpenError> {
    if !valid_chat(chat) {
        return Err(OpenError::Invalid("chat must be 1 to 96 letters, digits, dots, dashes or underscores.".into()));
    }
    let mut pool = shared.lock().unwrap();
    if let Some(engine) = pool.engines.get_mut(chat).filter(|engine| engine.exited_ms.is_none()) {
        engine.reuses += 1;
        if engine.attached.is_none() {
            engine.last_used_ms = now_ms();
        }
        return Ok((200, pool.engine_view(chat, true, true, &[])));
    }
    if pool.engines.contains_key(chat) {
        pool.stop(chat, "exited");
    }
    valid_command(command, &pool.config.engine_root).map_err(OpenError::Invalid)?;
    valid_env(env).map_err(OpenError::Invalid)?;
    pool.host = memory::host();
    let loads = pool.loads();
    let need = policy::estimate(&loads, pool.config.limits);
    let Some(evict) = policy::make_room(&loads, pool.host, need, pool.config.limits) else {
        return Err(OpenError::Full(format!(
            "the host has {} MB in use of a {} MB budget and every warm engine is in a turn.",
            pool.host.used / 1024 / 1024,
            policy::budget(pool.host, pool.config.limits) / 1024 / 1024
        )));
    };
    for other in &evict {
        pool.stop(other, "memory");
    }
    let kept = pool.spawn(shared, chat, command, env)?;
    Ok((201, pool.engine_view(chat, false, kept, &evict)))
}

pub fn close(shared: &Shared, chat: &str) -> bool {
    let mut pool = shared.lock().unwrap();
    if !pool.engines.contains_key(chat) {
        return false;
    }
    pool.stop(chat, "closed");
    true
}

pub fn attach(shared: &Shared, chat: &str, from: Option<u64>) -> Option<Attached> {
    let mut pool = shared.lock().unwrap();
    let id = pool.next_attach;
    pool.next_attach += 1;
    let cut_ms = pool.config.cut_ms;
    let engine = pool.engines.get_mut(chat).filter(|engine| engine.exited_ms.is_none())?;
    let (sink, frames) = channel();
    if let Some((_, previous)) = engine.attached.replace((id, sink)) {
        let _ = previous.send(Frame::Closed("replaced".into()));
    }
    engine.resting = false;
    engine.last_used_ms = now_ms();
    let since = engine.replay.since(from.unwrap_or(engine.handed));
    if from.is_some() {
        engine.replay.ack(from.unwrap_or(0));
    }
    engine.handed = engine.replay.last();
    let input = engine.stdin.lock().unwrap().seq;
    let attached = Attached {
        id,
        frames,
        stdin: engine.stdin.clone(),
        missed: since.missed,
        replay: since.frames,
        engine: format!("{}-{}", engine.pid, engine.started_ms),
        input,
        cut_ms,
    };
    pool.streams.attaches += 1;
    if from.is_some_and(|from| from > 0) {
        pool.streams.resumed += 1;
    }
    pool.streams.replayed += attached.replay.len() as u64;
    pool.streams.missed += attached.missed;
    Some(attached)
}

pub fn confirm(shared: &Shared, chat: &str, id: u64, through: u64) {
    let mut pool = shared.lock().unwrap();
    if let Some(engine) = pool.engines.get_mut(chat).filter(|engine| engine.attached.as_ref().is_some_and(|(current, _)| *current == id)) {
        engine.replay.ack(through);
    }
}

pub fn note_cut(shared: &Shared) {
    shared.lock().unwrap().streams.cuts += 1;
}

pub fn detach(shared: &Shared, chat: &str, id: u64) {
    let mut pool = shared.lock().unwrap();
    if let Some(engine) = pool.engines.get_mut(chat) {
        if engine.attached.as_ref().is_some_and(|(current, _)| *current == id) {
            engine.attached = None;
            engine.resting = false;
            engine.last_used_ms = now_ms();
        }
    }
}

pub fn rest(shared: &Shared, chat: &str, id: u64, resting: bool) {
    let mut pool = shared.lock().unwrap();
    if let Some(engine) = pool.engines.get_mut(chat).filter(|engine| engine.attached.as_ref().is_some_and(|(current, _)| *current == id)) {
        if resting && !engine.resting {
            engine.last_used_ms = now_ms();
        }
        engine.resting = resting;
    }
}

pub fn sweep(shared: &Shared, round: u64) {
    let mut pool = shared.lock().unwrap();
    let now = now_ms();
    let mut finished = Vec::new();
    for (chat, engine) in pool.engines.iter_mut() {
        if engine.exited_ms.is_none() && matches!(engine.child.try_wait(), Ok(Some(_))) {
            engine.exited_ms = Some(now);
        }
        if let Some(at) = engine.exited_ms {
            if engine.output_closed >= 2 || now.saturating_sub(at) > 2000 {
                finished.push(chat.clone());
            }
        }
    }
    for chat in finished {
        pool.stop(&chat, "exited");
    }
    if round % 3 == 0 {
        pool.refresh_memory();
        let limits = pool.config.limits;
        for chat in policy::idle_out(&pool.loads(), now, limits) {
            pool.stop(&chat, "idle");
        }
        for chat in policy::relieve(&pool.loads(), pool.host, limits) {
            pool.stop(&chat, "memory");
        }
    }
    if round % SCRATCH_ROUNDS == 0 {
        drop(pool);
        hold_scratch(shared);
    }
}

fn engine_processes(all: &[memory::Process], uid: Option<u32>, engine: i32) -> Vec<memory::Process> {
    if let Some(uid) = uid {
        return all.iter().filter(|process| process.uid == uid).copied().collect();
    }
    let mut tree = HashSet::from([engine]);
    loop {
        let before = tree.len();
        for process in all {
            if tree.contains(&process.parent) {
                tree.insert(process.pid);
            }
        }
        if tree.len() == before {
            break;
        }
    }
    all.iter().filter(|process| tree.contains(&process.pid)).copied().collect()
}

fn commands_of(processes: &[memory::Process], engine: i32) -> Vec<i32> {
    let engine_groups: HashSet<i32> = std::iter::once(engine).chain(processes.iter().filter(|process| process.parent == engine).map(|process| process.group)).collect();
    processes.iter().filter(|process| !process.shell && !engine_groups.contains(&process.group)).map(|process| process.pid).collect()
}

pub fn hold_scratch(shared: &Shared) {
    let (slots, root) = {
        let pool = shared.lock().unwrap();
        let slots: Vec<(String, u32, u32, PathBuf)> = pool.engines.iter().map(|(chat, engine)| (chat.clone(), engine.slot, engine.pid, pool.slot_dir(engine.slot))).collect();
        (slots, pool.config.root.clone())
    };
    let measured: Vec<(String, u32, u32, u64)> = slots.into_iter().map(|(chat, slot, pid, dir)| (chat, slot, pid, memory::dir_bytes(&dir))).collect();
    let available = memory::available_bytes(&root);
    let shell = std::env::current_exe().ok();
    let as_root = unsafe { libc::geteuid() } == 0;
    let mut all: Option<Vec<memory::Process>> = None;
    let mut pool = shared.lock().unwrap();
    let (limit, floor) = (pool.config.scratch_bytes, pool.config.disk_floor_bytes);
    let mut largest: Option<(String, u64)> = None;
    for (chat, slot, pid, bytes) in measured {
        let Some(engine) = pool.engines.get_mut(&chat).filter(|engine| engine.slot == slot && engine.pid == pid) else { continue };
        let grew = bytes > engine.scratch.saturating_add(MIB);
        engine.scratch = bytes;
        if largest.as_ref().is_none_or(|(_, most)| bytes > *most) {
            largest = Some((chat.clone(), bytes));
        }
        if bytes <= limit || (!grew && engine.stopping.is_empty()) {
            engine.stopping.clear();
            continue;
        }
        let all = all.get_or_insert_with(|| memory::processes(shell.as_deref()));
        let commands = commands_of(&engine_processes(all, as_root.then(|| uid_of(slot)), pid as i32), pid as i32);
        let (again, rest): (Vec<i32>, Vec<i32>) = commands.into_iter().partition(|process| engine.stopping.contains(process));
        for process in &again {
            unsafe { libc::kill(*process, libc::SIGKILL) };
        }
        let first = if grew { rest } else { Vec::new() };
        for process in &first {
            unsafe { libc::kill(*process, libc::SIGTERM) };
        }
        if !first.is_empty() {
            eprintln!("laterdog pool: {chat}'s scratch folder holds {} MB, over its {} MB, so {} of its command processes were stopped", bytes / MIB, limit / MIB, first.len());
        }
        engine.stopping = first;
    }
    if let (Some(available), Some((chat, bytes))) = (available, largest) {
        if available < floor {
            eprintln!("laterdog pool: this host has {} MB of disk left, under its {} MB floor, so {chat}, whose scratch folder is the largest at {} MB, was closed", available / MIB, floor / MIB, bytes / MIB);
            pool.stop(&chat, "disk_full");
        }
    }
}

pub fn prepare_host(config: &Config) {
    let _ = fs::create_dir_all(&config.root);
    let _ = fs::set_permissions(&config.root, fs::Permissions::from_mode(0o711));
    if unsafe { libc::geteuid() } != 0 {
        return;
    }
    let mut dir = Path::new(&config.engine_root);
    while let Some(parent) = dir.parent() {
        if dir.as_os_str().len() > 1 {
            if let Ok(meta) = fs::metadata(dir) {
                let mode = meta.permissions().mode() & 0o7777;
                let _ = fs::set_permissions(dir, fs::Permissions::from_mode(mode | 0o011));
            }
        }
        dir = parent;
    }
    let _ = fs::create_dir_all(&config.shell_dir);
    let target = config.shell_dir.join("bash");
    if let Ok(exe) = std::env::current_exe() {
        let _ = fs::remove_file(&target);
        let _ = symlink(exe, &target);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_only_engines_installed_under_the_engine_root() {
        let root = "/home/dog/.laterdog-engine/cli/";
        assert!(valid_command(&["/home/dog/.laterdog-engine/cli/x-1/node_modules/.bin/x".into(), "-p".into()], root).is_ok());
        assert!(valid_command(&["/bin/sh".into()], root).is_err());
        assert!(valid_command(&["/home/dog/.laterdog-engine/cli/../../../bin/sh".into()], root).is_err());
        assert!(valid_command(&[], root).is_err());
    }

    #[test]
    fn keeps_the_scratch_folder_paths_and_limits_out_of_the_callers_reach() {
        assert!(valid_env(&[("API_KEY".into(), "x".into())]).is_ok());
        for name in ["HOME", "PATH", "SHELL", "LATERDOG_POOL_COMMAND_SECONDS", "lower", "1X"] {
            assert!(valid_env(&[(name.into(), "x".into())]).is_err(), "{name}");
        }
    }


    fn keeping_pool(name: &str, max_engines: u32, keep_total_bytes: u64) -> (Shared, PathBuf) {
        let root = std::env::temp_dir().join(format!("laterdog-pool-keep-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let config = Config {
            root: root.clone(),
            engine_root: "/bin/".into(),
            shell_dir: root.join("shell"),
            limits: Limits { budget_percent: 95, idle_ms: 600_000, estimate_floor: 0 },
            scratch_bytes: 64 * 1024 * 1024,
            disk_floor_bytes: 0,
            command_seconds: 60,
            command_bytes: 1024 * 1024,
            max_engines,
            buffer_bytes: 1024,
            cut_ms: 0,
            keep_chat_bytes: 1024 * 1024,
            keep_total_bytes,
        };
        (Arc::new(Mutex::new(Pool::new(config))), root)
    }

    fn start(shared: &Shared, chat: &str) -> Value {
        open(shared, chat, &["/bin/sh".into(), "-c".into(), "sleep 30".into()], &[(KEEP_ENV.into(), "1".into())]).ok().expect("the engine starts").1
    }

    fn slot_file(shared: &Shared, slot: u64) -> PathBuf {
        shared.lock().unwrap().slot_dir(slot as u32).join("tmp").join("session.jsonl")
    }

    #[test]
    fn gives_a_returning_chat_its_own_kept_folder_back_and_never_another_chats() {
        let (shared, root) = keeping_pool("return", 2, 64 * 1024 * 1024);
        let first = start(&shared, "chat-a");
        assert_eq!(first["kept"], false);
        let slot = first["slot"].as_u64().unwrap();
        fs::write(slot_file(&shared, slot), "turn one\n").unwrap();
        assert!(close(&shared, "chat-a"));
        assert!(slot_file(&shared, slot).exists(), "the closed chat's folder stays on the host");

        let other = start(&shared, "chat-b");
        assert_ne!(other["slot"].as_u64().unwrap(), slot, "a new chat takes a slot nobody kept");
        assert_eq!(other["kept"], false);

        let back = start(&shared, "chat-a");
        assert_eq!(back["kept"], true);
        assert_eq!(back["slot"].as_u64().unwrap(), slot);
        assert_eq!(fs::read_to_string(slot_file(&shared, slot)).unwrap(), "turn one\n");
        let status = shared.lock().unwrap().status();
        assert_eq!(status["kept"]["returned"], 1);
        close(&shared, "chat-a");
        close(&shared, "chat-b");
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn wipes_a_kept_folder_before_another_chat_uses_its_slot_and_stays_under_its_total() {
        let (shared, root) = keeping_pool("crowd", 1, 64 * 1024 * 1024);
        let first = start(&shared, "chat-a");
        let slot = first["slot"].as_u64().unwrap();
        fs::write(slot_file(&shared, slot), "private to chat a\n").unwrap();
        close(&shared, "chat-a");
        let other = start(&shared, "chat-b");
        assert_eq!(other["slot"].as_u64().unwrap(), slot);
        assert_eq!(other["kept"], false);
        assert!(!slot_file(&shared, slot).exists(), "chat b never sees chat a's files");
        close(&shared, "chat-b");
        let back = start(&shared, "chat-a");
        assert_eq!(back["kept"], false, "chat a's folder was given up for chat b");
        close(&shared, "chat-a");
        let _ = fs::remove_dir_all(root);

        let (once, root) = keeping_pool("once", 2, 64 * 1024 * 1024);
        let one = open(&once, "one-shot", &["/bin/sh".into(), "-c".into(), "sleep 30".into()], &[]).ok().expect("the engine starts").1;
        fs::write(slot_file(&once, one["slot"].as_u64().unwrap()), "x").unwrap();
        close(&once, "one-shot");
        assert_eq!(once.lock().unwrap().status()["kept"]["chats"], 0, "an engine the home did not ask to keep leaves nothing behind");
        assert!(!slot_file(&once, one["slot"].as_u64().unwrap()).exists());
        let _ = fs::remove_dir_all(root);

        let (tight, root) = keeping_pool("tight", 3, 1);
        let one = start(&tight, "chat-a");
        fs::write(slot_file(&tight, one["slot"].as_u64().unwrap()), "x".repeat(8192)).unwrap();
        close(&tight, "chat-a");
        let status = tight.lock().unwrap().status();
        assert_eq!(status["kept"]["chats"], 0, "nothing is kept past the host's total");
        assert!(!slot_file(&tight, one["slot"].as_u64().unwrap()).exists());
        let _ = fs::remove_dir_all(root);
    }

    fn process(pid: i32, parent: i32, group: i32, shell: bool) -> memory::Process {
        memory::Process { pid, parent, group, uid: 20001, shell }
    }

    #[test]
    fn picks_a_chats_commands_and_never_its_engine_its_engines_own_tools_or_the_shell_that_runs_them() {
        let relay = process(100, 1, 100, false);
        let engine = process(101, 100, 101, false);
        let search = process(102, 101, 101, false);
        let shell = process(103, 101, 103, true);
        let command = process(104, 103, 104, false);
        let download = process(105, 104, 104, false);
        let left_running = process(106, 1, 106, false);
        let table = [relay, engine, search, shell, command, download, left_running];
        assert_eq!(commands_of(&table, relay.pid), vec![command.pid, download.pid, left_running.pid]);

        let stranger = memory::Process { pid: 200, parent: 1, group: 200, uid: 20002, shell: false };
        let everyone = [table.as_slice(), &[stranger]].concat();
        assert_eq!(engine_processes(&everyone, Some(20001), relay.pid), table.to_vec());
        let descendants: Vec<i32> = engine_processes(&everyone, None, relay.pid).iter().map(|found| found.pid).collect();
        assert_eq!(descendants, vec![100, 101, 102, 103, 104, 105], "without its own user, a chat is only what its engine started");
    }

    #[test]
    fn closes_the_engine_with_the_largest_scratch_folder_only_when_the_host_disk_runs_low() {
        let (shared, root) = keeping_pool("disk", 3, 0);
        let big = start(&shared, "chat-big");
        let small = start(&shared, "chat-small");
        fs::write(slot_file(&shared, big["slot"].as_u64().unwrap()), vec![7u8; 2 * 1024 * 1024]).unwrap();
        fs::write(slot_file(&shared, small["slot"].as_u64().unwrap()), "x").unwrap();
        hold_scratch(&shared);
        assert_eq!(shared.lock().unwrap().engines.len(), 2, "a host with disk to spare closes nothing");

        shared.lock().unwrap().config.disk_floor_bytes = u64::MAX;
        hold_scratch(&shared);
        let pool = shared.lock().unwrap();
        assert!(!pool.engines.contains_key("chat-big"));
        assert!(pool.engines.contains_key("chat-small"));
        assert_eq!(pool.evictions.back().unwrap()["reason"], "disk_full");
        drop(pool);
        close(&shared, "chat-small");
        let _ = fs::remove_dir_all(root);
    }

    #[cfg(target_os = "linux")]
    fn running(pid: i32) -> bool {
        fs::read_to_string(format!("/proc/{pid}/stat")).ok().and_then(|stat| stat[stat.rfind(')')? + 2..].chars().next()).is_some_and(|state| state != 'Z')
    }

    #[cfg(target_os = "linux")]
    fn read_pid(path: &Path) -> Option<i32> {
        fs::read_to_string(path).ok()?.trim().parse().ok()
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn stops_the_commands_filling_a_scratch_folder_and_keeps_the_engine_and_its_own_processes() {
        let (shared, root) = keeping_pool("fill", 1, 0);
        let scripts = root.join("scripts");
        fs::create_dir_all(&scripts).unwrap();
        fs::write(scripts.join("engine.sh"), "echo $$ > \"$HOME/../tmp/engine.pid\"\nsetsid /bin/sh \"$1/command.sh\" &\nexec sleep 30\n").unwrap();
        fs::write(scripts.join("command.sh"), "echo $$ > \"$HOME/../tmp/command.pid\"\ni=0\nwhile [ $i -lt 96 ]; do i=$((i+1)); head -c 1048576 /dev/zero > \"$HOME/fill.$i\"; done\nexec sleep 30\n").unwrap();
        let relay = format!("setsid /bin/sh {0}/engine.sh {0} & exec sleep 30", scripts.display());
        let opened = open(&shared, "chat-fill", &["/bin/sh".into(), "-c".into(), relay], &[]).ok().expect("the engine starts").1;
        let slot = shared.lock().unwrap().slot_dir(opened["slot"].as_u64().unwrap() as u32);
        let limit = shared.lock().unwrap().config.scratch_bytes;
        let began = Instant::now();
        while memory::dir_bytes(&slot) <= limit && began.elapsed() < Duration::from_secs(30) {
            thread::sleep(Duration::from_millis(100));
        }
        let relay_pid = shared.lock().unwrap().engines["chat-fill"].pid as i32;
        let engine_pid = read_pid(&slot.join("tmp/engine.pid")).expect("the engine wrote its pid");
        let command_pid = read_pid(&slot.join("tmp/command.pid")).expect("the command wrote its pid");
        assert!(memory::dir_bytes(&slot) > limit, "the command filled the scratch folder past its limit");

        hold_scratch(&shared);
        let stopping = Instant::now();
        while running(command_pid) && stopping.elapsed() < Duration::from_secs(10) {
            thread::sleep(Duration::from_millis(100));
            if stopping.elapsed() > Duration::from_secs(3) {
                hold_scratch(&shared);
            }
        }
        assert!(!running(command_pid), "the command filling the folder was stopped");
        assert!(running(relay_pid), "the engine the home talks to still runs");
        assert!(running(engine_pid), "the engine's own process group still runs");
        let status = shared.lock().unwrap().status();
        let engine = status["engines"].as_array().unwrap().iter().find(|engine| engine["chat"] == "chat-fill").cloned().expect("the chat keeps its engine");
        assert!(engine["scratchBytes"].as_u64().unwrap() > limit);

        unsafe { libc::kill(engine_pid, libc::SIGKILL) };
        close(&shared, "chat-fill");
        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn names_chats_safely() {
        assert!(valid_chat("dog_abc-123.t1"));
        for bad in ["", ".hidden", "a/b", "a b", &"x".repeat(97)] {
            assert!(!valid_chat(bad), "{bad}");
        }
    }
}
