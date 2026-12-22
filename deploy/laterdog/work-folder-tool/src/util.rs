use std::ffi::{CString, OsStr};
use std::fs;
use std::io::{self, Write};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

#[derive(Debug, Clone)]
pub struct Fail {
    pub message: String,
    pub code: Option<String>,
}

pub type R<T> = Result<T, Fail>;

pub const FOLDER_GONE: &str = "FOLDER_GONE";
pub const FOLDER_GONE_EXIT: i32 = 75;

pub fn fail<T>(message: impl Into<String>) -> R<T> {
    Err(Fail { message: message.into(), code: None })
}

pub fn failure(message: impl Into<String>) -> Fail {
    Fail { message: message.into(), code: None }
}

pub fn coded<T>(message: &str, code: &str) -> R<T> {
    Err(Fail { message: message.to_string(), code: Some(code.to_string()) })
}

fn uv(errno: i32) -> (&'static str, &'static str) {
    match errno {
        libc::ENOENT => ("ENOENT", "no such file or directory"),
        libc::EEXIST => ("EEXIST", "file already exists"),
        libc::EACCES => ("EACCES", "permission denied"),
        libc::EPERM => ("EPERM", "operation not permitted"),
        libc::ENOTDIR => ("ENOTDIR", "not a directory"),
        libc::EISDIR => ("EISDIR", "illegal operation on a directory"),
        libc::ENOTEMPTY => ("ENOTEMPTY", "directory not empty"),
        libc::ELOOP => ("ELOOP", "too many symbolic links encountered"),
        libc::EBUSY => ("EBUSY", "resource busy or locked"),
        libc::ENOSPC => ("ENOSPC", "no space left on device"),
        libc::EXDEV => ("EXDEV", "cross-device link not permitted"),
        libc::EINVAL => ("EINVAL", "invalid argument"),
        libc::EMLINK => ("EMLINK", "too many links"),
        libc::ENAMETOOLONG => ("ENAMETOOLONG", "name too long"),
        libc::EROFS => ("EROFS", "read-only file system"),
        libc::EIO => ("EIO", "i/o error"),
        libc::ETXTBSY => ("ETXTBSY", "text file is busy"),
        libc::EMFILE => ("EMFILE", "too many open files"),
        libc::ENFILE => ("ENFILE", "file table overflow"),
        libc::EAGAIN => ("EAGAIN", "resource temporarily unavailable"),
        libc::ENXIO => ("ENXIO", "no such device or address"),
        libc::EFBIG => ("EFBIG", "file too large"),
        libc::EDQUOT => ("EDQUOT", "disk quota exceeded"),
        libc::ESTALE => ("ESTALE", "stale file handle"),
        libc::EBADF => ("EBADF", "bad file descriptor"),
        libc::ENOMEM => ("ENOMEM", "not enough memory"),
        libc::EINTR => ("EINTR", "interrupted system call"),
        libc::ENODEV => ("ENODEV", "no such device"),
        libc::EOVERFLOW => ("EOVERFLOW", "value too large for defined data type"),
        _ => ("UNKNOWN", "unknown error"),
    }
}

pub fn io_fail(e: &io::Error, syscall: &str, path: &str, dest: Option<&str>) -> Fail {
    match e.raw_os_error() {
        Some(errno) => {
            let (code, text) = uv(errno);
            let message = match dest {
                Some(d) => format!("{code}: {text}, {syscall} '{path}' -> '{d}'"),
                None => format!("{code}: {text}, {syscall} '{path}'"),
            };
            Fail { message, code: Some(code.to_string()) }
        }
        None => Fail { message: e.to_string(), code: None },
    }
}

pub fn errno_of(e: &Fail) -> Option<&str> {
    e.code.as_deref()
}

pub fn now_ms() -> f64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as f64).unwrap_or(0.0)
}

pub fn sleep_ms(ms: f64) {
    if ms > 0.0 {
        std::thread::sleep(Duration::from_millis(ms as u64));
    }
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    hex(&Sha256::digest(bytes))
}

pub fn hex(bytes: &[u8]) -> String {
    const D: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        out.push(D[(b >> 4) as usize] as char);
        out.push(D[(b & 15) as usize] as char);
    }
    out
}

pub fn valid_hash(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
}

pub fn random_uuid() -> String {
    let mut b = [0u8; 16];
    getrandom::fill(&mut b).expect("random bytes");
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let h = hex(&b);
    format!("{}-{}-{}-{}-{}", &h[0..8], &h[8..12], &h[12..16], &h[16..20], &h[20..32])
}

pub fn random_name(len: usize) -> String {
    const A: &[u8] = b"abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
    let mut b = vec![0u8; len];
    getrandom::fill(&mut b).expect("random bytes");
    b.iter().map(|x| A[(*x as usize) % A.len()] as char).collect()
}

fn normalize_string(path: &str, allow_above_root: bool) -> String {
    let mut res: Vec<&str> = Vec::new();
    for part in path.split('/') {
        if part.is_empty() || part == "." {
            continue;
        }
        if part == ".." {
            if let Some(last) = res.last() {
                if *last != ".." {
                    res.pop();
                    continue;
                }
            }
            if allow_above_root {
                res.push("..");
            }
            continue;
        }
        res.push(part);
    }
    res.join("/")
}

pub fn normalize(path: &str) -> String {
    if path.is_empty() {
        return ".".into();
    }
    let abs = path.starts_with('/');
    let trailing = path.ends_with('/');
    let mut p = normalize_string(path, !abs);
    if p.is_empty() {
        if abs {
            return "/".into();
        }
        return if trailing { "./".into() } else { ".".into() };
    }
    if trailing {
        p.push('/');
    }
    if abs {
        format!("/{p}")
    } else {
        p
    }
}

pub fn join(parts: &[&str]) -> String {
    let joined = parts.iter().filter(|p| !p.is_empty()).cloned().collect::<Vec<_>>().join("/");
    if joined.is_empty() {
        ".".into()
    } else {
        normalize(&joined)
    }
}

pub fn join2(a: &str, b: &str) -> String {
    join(&[a, b])
}

pub fn cwd() -> String {
    std::env::current_dir().map(|p| p.to_string_lossy().into_owned()).unwrap_or_else(|_| "/".into())
}

pub fn resolve(parts: &[&str]) -> String {
    let mut resolved = String::new();
    let mut abs = false;
    for p in parts.iter().rev() {
        if p.is_empty() {
            continue;
        }
        resolved = if resolved.is_empty() { p.to_string() } else { format!("{p}/{resolved}") };
        if p.starts_with('/') {
            abs = true;
            break;
        }
    }
    if !abs {
        let c = cwd();
        resolved = if resolved.is_empty() { c.clone() } else { format!("{c}/{resolved}") };
        abs = c.starts_with('/');
    }
    let n = normalize_string(&resolved, !abs);
    if abs {
        format!("/{n}")
    } else if n.is_empty() {
        ".".into()
    } else {
        n
    }
}

pub fn dirname(p: &str) -> String {
    if p.is_empty() {
        return ".".into();
    }
    let b = p.as_bytes();
    let has_root = b[0] == b'/';
    let mut end: isize = -1;
    let mut matched_slash = true;
    let mut i = b.len() as isize - 1;
    while i >= 1 {
        if b[i as usize] == b'/' {
            if !matched_slash {
                end = i;
                break;
            }
        } else {
            matched_slash = false;
        }
        i -= 1;
    }
    if end == -1 {
        return if has_root { "/".into() } else { ".".into() };
    }
    if has_root && end == 1 {
        return "//".into();
    }
    p[..end as usize].to_string()
}

pub fn basename(p: &str) -> String {
    let trimmed = p.trim_end_matches('/');
    if trimmed.is_empty() {
        return String::new();
    }
    match trimmed.rfind('/') {
        Some(i) => trimmed[i + 1..].to_string(),
        None => trimmed.to_string(),
    }
}

pub fn is_absolute(p: &str) -> bool {
    p.starts_with('/')
}

pub fn relative(from: &str, to: &str) -> String {
    let from = resolve(&[from]);
    let to = resolve(&[to]);
    if from == to {
        return String::new();
    }
    let f = from.as_bytes();
    let t = to.as_bytes();
    let from_start = 1usize;
    let from_end = f.len();
    let from_len = from_end - from_start;
    let to_start = 1usize;
    let to_len = t.len() - to_start;
    let length = from_len.min(to_len);
    let mut last_common_sep: isize = -1;
    let mut i = 0usize;
    while i < length {
        let fc = f[from_start + i];
        if fc != t[to_start + i] {
            break;
        } else if fc == b'/' {
            last_common_sep = i as isize;
        }
        i += 1;
    }
    if i == length {
        if to_len > length {
            if t[to_start + i] == b'/' {
                return to[to_start + i + 1..].to_string();
            }
            if i == 0 {
                return to[to_start + i..].to_string();
            }
        } else if from_len > length {
            if f[from_start + i] == b'/' {
                last_common_sep = i as isize;
            } else if i == 0 {
                last_common_sep = 0;
            }
        }
    }
    let mut out = String::new();
    let mut j = (from_start as isize + last_common_sep + 1) as usize;
    while j <= from_end {
        if j == from_end || f[j] == b'/' {
            out.push_str(if out.is_empty() { ".." } else { "/.." });
        }
        j += 1;
    }
    let tail_start = (to_start as isize + last_common_sep) as usize;
    format!("{out}{}", &to[tail_start..])
}

pub struct Stat {
    pub dev: u64,
    pub ino: u64,
    pub size: u64,
    pub mode: u32,
    pub nlink: u64,
    pub mtime_ns: i128,
    pub ctime_ns: i128,
    pub atime_ns: i128,
}

impl Stat {
    pub fn from(m: &fs::Metadata) -> Stat {
        Stat {
            dev: m.dev(),
            ino: m.ino(),
            size: m.size(),
            mode: m.mode(),
            nlink: m.nlink(),
            mtime_ns: m.mtime() as i128 * 1_000_000_000 + m.mtime_nsec() as i128,
            ctime_ns: m.ctime() as i128 * 1_000_000_000 + m.ctime_nsec() as i128,
            atime_ns: m.atime() as i128 * 1_000_000_000 + m.atime_nsec() as i128,
        }
    }
    pub fn is_dir(&self) -> bool {
        self.mode & libc::S_IFMT == libc::S_IFDIR
    }
    pub fn is_file(&self) -> bool {
        self.mode & libc::S_IFMT == libc::S_IFREG
    }
    pub fn is_symlink(&self) -> bool {
        self.mode & libc::S_IFMT == libc::S_IFLNK
    }
    pub fn is_socket_or_fifo(&self) -> bool {
        let kind = self.mode & libc::S_IFMT;
        kind == libc::S_IFSOCK || kind == libc::S_IFIFO
    }
    pub fn stamp(&self) -> String {
        format!("{}:{}:{}:{}:{}:{}", self.dev, self.ino, self.size, self.mode, self.mtime_ns, self.ctime_ns)
    }
    pub fn perm(&self) -> u32 {
        self.mode & 0o7777
    }
    pub fn mtime_ms(&self) -> f64 {
        ((self.mtime_ns / 1000) as f64) / 1000.0
    }
    pub fn inode(&self) -> String {
        format!("{}:{}", self.dev, self.ino)
    }
}

pub fn lstat(path: &str) -> R<Stat> {
    fs::symlink_metadata(path).map(|m| Stat::from(&m)).map_err(|e| io_fail(&e, "lstat", path, None))
}

pub fn lstat_maybe(path: &str) -> R<Option<Stat>> {
    match fs::symlink_metadata(path) {
        Ok(m) => Ok(Some(Stat::from(&m))),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(io_fail(&e, "lstat", path, None)),
    }
}

pub fn lstat_or_none(path: &str) -> R<Option<Stat>> {
    match fs::symlink_metadata(path) {
        Ok(m) => Ok(Some(Stat::from(&m))),
        Err(e) if matches!(e.raw_os_error(), Some(libc::ENOENT) | Some(libc::ENOTDIR)) => Ok(None),
        Err(e) => Err(io_fail(&e, "lstat", path, None)),
    }
}

pub fn exists(path: &str) -> bool {
    fs::metadata(path).is_ok()
}

pub fn realpath(path: &str) -> R<String> {
    fs::canonicalize(path)
        .map(|p| p.to_string_lossy().into_owned())
        .map_err(|e| io_fail(&e, "lstat", path, None))
}

pub fn read_text(path: &str) -> R<String> {
    fs::read(path).map(|b| String::from_utf8_lossy(&b).into_owned()).map_err(|e| io_fail(&e, "open", path, None))
}

pub fn mkdir(path: &str, mode: u32) -> R<()> {
    use std::os::unix::fs::DirBuilderExt;
    fs::DirBuilder::new().mode(mode).create(path).map_err(|e| io_fail(&e, "mkdir", path, None))
}

pub fn mkdir_p(path: &str, mode: u32) -> R<()> {
    use std::os::unix::fs::DirBuilderExt;
    fs::DirBuilder::new().recursive(true).mode(mode).create(path).map_err(|e| io_fail(&e, "mkdir", path, None))
}

pub fn rm_force(path: &str) -> R<()> {
    match fs::symlink_metadata(path) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(io_fail(&e, "rm", path, None)),
        Ok(m) if m.is_dir() => fs::remove_dir_all(path).or_else(|e| if e.kind() == io::ErrorKind::NotFound { Ok(()) } else { Err(e) }).map_err(|e| io_fail(&e, "rm", path, None)),
        Ok(_) => fs::remove_file(path).or_else(|e| if e.kind() == io::ErrorKind::NotFound { Ok(()) } else { Err(e) }).map_err(|e| io_fail(&e, "rm", path, None)),
    }
}

pub fn rmdir(path: &str) -> R<()> {
    fs::remove_dir(path).map_err(|e| io_fail(&e, "rmdir", path, None))
}

pub fn unlink(path: &str) -> R<()> {
    fs::remove_file(path).map_err(|e| io_fail(&e, "unlink", path, None))
}

pub fn rename(from: &str, to: &str) -> R<()> {
    fs::rename(from, to).map_err(|e| io_fail(&e, "rename", from, Some(to)))
}

pub fn hard_link(from: &str, to: &str) -> R<()> {
    fs::hard_link(from, to).map_err(|e| io_fail(&e, "link", from, Some(to)))
}

pub fn symlink(target: &str, path: &str) -> R<()> {
    std::os::unix::fs::symlink(target, path).map_err(|e| io_fail(&e, "symlink", target, Some(path)))
}

pub fn readlink_bytes(path: &str) -> R<Vec<u8>> {
    fs::read_link(path).map(|p| p.as_os_str().as_bytes().to_vec()).map_err(|e| io_fail(&e, "readlink", path, None))
}

pub fn readlink(path: &str) -> R<String> {
    readlink_bytes(path).map(|b| String::from_utf8_lossy(&b).into_owned())
}

pub fn chmod(path: &str, mode: u32) -> R<()> {
    fs::set_permissions(path, fs::Permissions::from_mode(mode)).map_err(|e| io_fail(&e, "chmod", path, None))
}

pub fn read_dir_sorted(path: &str) -> R<Vec<Vec<u8>>> {
    let mut names = Vec::new();
    for entry in fs::read_dir(path).map_err(|e| io_fail(&e, "scandir", path, None))? {
        let entry = entry.map_err(|e| io_fail(&e, "scandir", path, None))?;
        names.push(entry.file_name().as_bytes().to_vec());
    }
    names.sort();
    Ok(names)
}

pub fn read_dir_names(path: &str) -> R<Vec<String>> {
    Ok(read_dir_sorted(path)?.into_iter().map(|b| String::from_utf8_lossy(&b).into_owned()).collect())
}

pub fn timespec(seconds: f64) -> libc::timespec {
    if seconds.is_infinite() {
        return libc::timespec { tv_sec: 0, tv_nsec: libc::UTIME_NOW };
    }
    if seconds.is_nan() {
        return libc::timespec { tv_sec: 0, tv_nsec: libc::UTIME_OMIT };
    }
    let mut sec = seconds as i64;
    let mut nsec = ((seconds - sec as f64) * 1e9) as i64;
    if nsec < 0 {
        nsec += 1_000_000_000;
        sec -= 1;
    }
    libc::timespec { tv_sec: sec as libc::time_t, tv_nsec: nsec as _ }
}

pub fn unix_seconds(value: f64) -> f64 {
    if value.is_finite() && value < 0.0 {
        now_ms() / 1000.0
    } else {
        value
    }
}

pub fn file_seconds(ms: f64) -> f64 {
    ms / 1000.0
}

fn cpath(path: &str) -> CString {
    CString::new(OsStr::new(path).as_bytes()).unwrap_or_else(|_| CString::new("\u{1}").unwrap())
}

pub fn set_times(path: &str, seconds: f64, follow: bool, syscall: &str) -> R<()> {
    let ts = [timespec(seconds), timespec(seconds)];
    let c = cpath(path);
    let flags = if follow { 0 } else { libc::AT_SYMLINK_NOFOLLOW };
    let rc = unsafe { libc::utimensat(libc::AT_FDCWD, c.as_ptr(), ts.as_ptr(), flags) };
    if rc != 0 {
        return Err(io_fail(&io::Error::last_os_error(), syscall, path, None));
    }
    Ok(())
}

pub fn set_times_fd(file: &fs::File, seconds: f64) -> R<()> {
    use std::os::fd::AsRawFd;
    let ts = [timespec(seconds), timespec(seconds)];
    let rc = unsafe { libc::futimens(file.as_raw_fd(), ts.as_ptr()) };
    if rc != 0 {
        return Err(io_fail(&io::Error::last_os_error(), "futime", "", None));
    }
    Ok(())
}

pub fn free_bytes(path: &str) -> R<f64> {
    let c = cpath(path);
    let mut s: libc::statvfs = unsafe { std::mem::zeroed() };
    let rc = unsafe { libc::statvfs(c.as_ptr(), &mut s) };
    if rc != 0 {
        return Err(io_fail(&io::Error::last_os_error(), "statfs", path, None));
    }
    let free = s.f_bavail as u128 * s.f_frsize as u128;
    Ok(if free > 9007199254740991 { 9007199254740991.0 } else { free as f64 })
}

pub fn write_atomic(path: &str, data: &str, mode: u32) -> R<()> {
    let tmp = format!("{path}.{}.{}.tmp", std::process::id(), random_uuid());
    let result = (|| -> R<()> {
        let mut f = fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(mode)
            .open(&tmp)
            .map_err(|e| io_fail(&e, "open", &tmp, None))?;
        f.write_all(data.as_bytes()).map_err(|e| io_fail(&e, "write", &tmp, None))?;
        f.sync_all().map_err(|e| io_fail(&e, "fsync", &tmp, None))?;
        drop(f);
        let delays = [5u64, 10, 20, 40, 80];
        let mut attempt = 0;
        loop {
            match fs::rename(&tmp, path) {
                Ok(()) => return Ok(()),
                Err(e) => {
                    let retry = matches!(e.raw_os_error(), Some(libc::EPERM) | Some(libc::EACCES) | Some(libc::EBUSY));
                    if !retry || attempt >= delays.len() {
                        return Err(io_fail(&e, "rename", &tmp, Some(path)));
                    }
                    std::thread::sleep(Duration::from_millis(delays[attempt]));
                    attempt += 1;
                }
            }
        }
    })();
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

pub fn write_plain(path: &str, data: &[u8], mode: u32) -> R<()> {
    let mut f = fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(mode)
        .open(path)
        .map_err(|e| io_fail(&e, "open", path, None))?;
    f.write_all(data).map_err(|e| io_fail(&e, "write", path, None))
}

pub struct Progress {
    last: Mutex<Option<Instant>>,
    pub enabled: bool,
}

impl Progress {
    pub fn new(enabled: bool) -> Progress {
        Progress { last: Mutex::new(None), enabled }
    }
    pub fn tick(&self) {
        if !self.enabled {
            return;
        }
        let mut last = self.last.lock().unwrap();
        let due = match *last {
            None => true,
            Some(at) => at.elapsed() > Duration::from_millis(1000),
        };
        if due {
            let _ = io::stderr().write_all(b"folder-progress\n");
            *last = Some(Instant::now());
        }
    }
}

pub fn lossy(raw: &[u8]) -> String {
    String::from_utf8_lossy(raw).into_owned()
}

pub fn safe_integer(v: f64) -> bool {
    v.fract() == 0.0 && v.abs() <= 9007199254740991.0
}
