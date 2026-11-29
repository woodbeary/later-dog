use crate::json::{self, Json};
use crate::util::*;
use std::io::{Read, Write};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

const EXCLUDES: &str = "# later.dog checkpoint excludes \u{2014} never snapshotted\n.git/\n.svn/\n.hg/\nnode_modules/\nbower_components/\n.pnpm-store/\n.venv/\nvenv/\n.direnv/\n__pycache__/\n.pytest_cache/\n.mypy_cache/\n.ruff_cache/\n.tox/\n.gradle/\nPods/\ndist/\nbuild/\nout/\n.next/\n.nuxt/\n.output/\n.svelte-kit/\ntarget/\ncoverage/\n.cache/\n.parcel-cache/\n.turbo/\n.vite/\n.terraform/\n*.log\nlogs/\n*.tmp\n*.swp\n.DS_Store\nThumbs.db\n*.env*\n.env\n.env.*\n*.pem\n*.key\n*.jpg\n*.jpeg\n*.png\n*.gif\n*.bmp\n*.tiff\n*.webp\n*.ico\n*.icns\n*.psd\n*.mp3\n*.wav\n*.flac\n*.ogg\n*.mp4\n*.mov\n*.avi\n*.mkv\n*.webm\n*.zip\n*.tar\n*.gz\n*.tgz\n*.bz2\n*.xz\n*.7z\n*.rar\n*.jar\n*.iso\n*.dmg\n*.sqlite\n*.sqlite3\n*.db\n*.parquet\n*.onnx\n*.safetensors\n*.gguf\n";
const GITCONFIG: &str = "[commit]\n\tgpgsign = false\n[core]\n\tautocrlf = false\n[gc]\n\tauto = 0\n";
const GIT_TIMEOUT: Duration = Duration::from_secs(120);
const MAX_BUFFER: usize = 16 * 1024 * 1024;
const LIVE_REFS: &str = "refs/laterdog-live/";

struct GitFail {
    timeout: bool,
    message: String,
}

type G<T> = Result<T, GitFail>;

fn home() -> String {
    std::env::var("HOME").ok().filter(|h| !h.is_empty()).unwrap_or_else(|| unsafe {
        let pw = libc::getpwuid(libc::getuid());
        if pw.is_null() {
            "/".to_string()
        } else {
            std::ffi::CStr::from_ptr((*pw).pw_dir).to_string_lossy().into_owned()
        }
    })
}

fn checkpoints_dir() -> String {
    let data = std::env::var("LATERDOG_HOME").unwrap_or_else(|_| join2(&home(), ".laterdog"));
    join2(&data, "checkpoints")
}

fn warn(message: &str) {
    let _ = std::io::stderr().write_all(format!("{message}\n").as_bytes());
}

fn capped(mut source: impl Read + Send + 'static, over: Arc<AtomicBool>) -> std::thread::JoinHandle<Vec<u8>> {
    std::thread::spawn(move || {
        let mut out = Vec::new();
        let mut buf = [0u8; 65536];
        loop {
            match source.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    out.extend_from_slice(&buf[..n]);
                    if out.len() > MAX_BUFFER {
                        over.store(true, Ordering::SeqCst);
                    }
                }
            }
        }
        out
    })
}

struct Git {
    cwd: String,
    env: Vec<(String, String)>,
}

impl Git {
    fn new(shadow: &str, cwd: &str) -> Git {
        let mut env: Vec<(String, String)> = std::env::vars().filter(|(k, _)| !k.starts_with("GIT_")).collect();
        let mut put = |k: &str, v: String| {
            env.retain(|(x, _)| x != k);
            env.push((k.to_string(), v));
        };
        put("GIT_DIR", join2(shadow, ".git"));
        put("GIT_WORK_TREE", resolve(&[cwd]));
        put("GIT_CONFIG_GLOBAL", join2(shadow, "gitconfig"));
        put("GIT_CONFIG_SYSTEM", join2(shadow, "gitconfig_empty"));
        put("GIT_AUTHOR_NAME", "later.dog Checkpoint".into());
        put("GIT_AUTHOR_EMAIL", "checkpoint@laterdog.local".into());
        put("GIT_COMMITTER_NAME", "later.dog Checkpoint".into());
        put("GIT_COMMITTER_EMAIL", "checkpoint@laterdog.local".into());
        Git { cwd: cwd.to_string(), env }
    }

    fn run(&self, args: &[&str], input: Option<&str>) -> G<String> {
        let mut cmd = Command::new("git");
        cmd.args(args).current_dir(&self.cwd).env_clear().envs(self.env.iter().map(|(k, v)| (k, v)));
        cmd.stdin(if input.is_some() { Stdio::piped() } else { Stdio::null() }).stdout(Stdio::piped()).stderr(Stdio::piped());
        let mut child = cmd.spawn().map_err(|e| GitFail { timeout: false, message: format!("git {}: spawn git {}", args[0], e) })?;
        if let Some(text) = input {
            let mut stdin = child.stdin.take().unwrap();
            let bytes = text.as_bytes().to_vec();
            std::thread::spawn(move || {
                let _ = stdin.write_all(&bytes);
            });
        }
        let over = Arc::new(AtomicBool::new(false));
        let out = capped(child.stdout.take().unwrap(), over.clone());
        let err = capped(child.stderr.take().unwrap(), over.clone());
        let start = Instant::now();
        let mut killed = false;
        let status = loop {
            match child.try_wait() {
                Ok(Some(s)) => break Some(s),
                Ok(None) => {
                    if start.elapsed() > GIT_TIMEOUT || over.load(Ordering::SeqCst) {
                        let _ = child.kill();
                        let _ = child.wait();
                        killed = true;
                        break None;
                    }
                    std::thread::sleep(Duration::from_millis(5));
                }
                Err(_) => break None,
            }
        };
        let stdout = out.join().unwrap_or_default();
        let stderr = err.join().unwrap_or_default();
        if killed || over.load(Ordering::SeqCst) {
            return Err(GitFail { timeout: true, message: format!("git {} timed out after 120 s", args[0]) });
        }
        let stdout = String::from_utf8_lossy(&stdout).into_owned();
        let stderr = String::from_utf8_lossy(&stderr).into_owned();
        match status {
            Some(s) if s.success() => Ok(stdout),
            _ => {
                let detail = if stderr.is_empty() { format!("Command failed: git {}\n", args.join(" ")) } else { stderr };
                let trimmed: String = detail.trim().chars().take(400).collect();
                Err(GitFail { timeout: false, message: format!("git {}: {}", args[0], trimmed) })
            }
        }
    }
}

fn git_available() -> bool {
    let mut child = match Command::new("git").arg("--version").stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn() {
        Ok(c) => c,
        Err(_) => return false,
    };
    let start = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(s)) => return s.success(),
            Ok(None) if start.elapsed() > Duration::from_secs(5) => {
                let _ = child.kill();
                let _ = child.wait();
                return false;
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(5)),
            Err(_) => return false,
        }
    }
}

fn stat_follow(path: &str) -> Option<std::fs::Metadata> {
    std::fs::metadata(path).ok()
}

fn refusal_reason(cwd: &str) -> Option<&'static str> {
    if !is_absolute(cwd) {
        return Some("the working folder must be an absolute path");
    }
    let requested = resolve(&[cwd]);
    let (stat, dir) = match (stat_follow(&requested), std::fs::canonicalize(&requested)) {
        (Some(s), Ok(d)) => (s, d.to_string_lossy().into_owned()),
        _ => return Some("the working folder does not exist"),
    };
    if !stat.is_dir() {
        return Some("the working folder is not a folder");
    }
    if dir == "/" {
        return Some("checkpoints are not taken at the filesystem root");
    }
    let requested_home = resolve(&[&home()]);
    let real = |p: &str| -> String {
        if exists(p) {
            std::fs::canonicalize(p).map(|x| x.to_string_lossy().into_owned()).unwrap_or_else(|_| p.to_string())
        } else {
            p.to_string()
        }
    };
    let home_dir = real(&requested_home);
    if requested == requested_home || dir == home_dir {
        return Some("checkpoints are not taken in the home folder");
    }
    for (name, reason) in [
        ("Desktop", "checkpoints are not taken in the Desktop folder"),
        ("Documents", "checkpoints are not taken in the Documents folder"),
        ("Downloads", "checkpoints are not taken in the Downloads folder"),
    ] {
        let requested_protected = join2(&requested_home, name);
        let protected_dir = real(&requested_protected);
        if requested == requested_protected || dir == protected_dir {
            return Some(reason);
        }
    }
    None
}

fn shadow_dir(bot: &str, cwd: &str) -> String {
    let key = &sha256_hex(resolve(&[cwd]).as_bytes())[..16];
    join(&[&checkpoints_dir(), bot, key])
}

fn live_ref(pin: &str) -> String {
    format!("{LIVE_REFS}{}", &sha256_hex(pin.as_bytes())[..16])
}

struct Head {
    hash: String,
    tree: String,
    base: Option<String>,
}

fn read_head(git: &Git) -> G<Head> {
    let out = git.run(&["log", "-2", "--format=%H %T %P", "HEAD"], None)?;
    let lines: Vec<Vec<String>> = out.split('\n').filter(|l| !l.is_empty()).map(|l| l.trim().split(' ').map(|s| s.to_string()).collect()).collect();
    let head = lines.first().cloned().unwrap_or_default();
    let hash = head.first().cloned().unwrap_or_default();
    let tree = head.get(1).cloned().unwrap_or_default();
    if hash.is_empty() || tree.is_empty() {
        let preview: String = out.chars().take(200).collect();
        return Err(GitFail { timeout: false, message: format!("git log: unexpected output {}", json::stringify(&Json::Str(preview))) });
    }
    let parents: Vec<String> = head[2..].to_vec();
    let base = if parents.is_empty() {
        Some(hash.clone())
    } else if parents.len() == 1 && lines.get(1).is_some_and(|p| p.len() == 2) {
        Some(parents[0].clone())
    } else {
        None
    };
    Ok(Head { hash, tree, base })
}

fn write_mode(path: &str, data: &str, mode: u32) -> G<()> {
    write_plain(path, data.as_bytes(), mode).map_err(|e| GitFail { timeout: false, message: e.message })
}

fn ensure_shadow(cwd: &str, git: &Git, shadow: &str) -> G<Head> {
    let f = |e: Fail| GitFail { timeout: false, message: e.message };
    mkdir_p(shadow, 0o700).map_err(f)?;
    write_mode(&join2(shadow, "gitconfig"), GITCONFIG, 0o600)?;
    write_mode(&join2(shadow, "gitconfig_empty"), "", 0o600)?;
    if !exists(&join(&[shadow, ".git", "HEAD"])) {
        git.run(&["init", "--initial-branch=main", "--template="], None)?;
    }
    mkdir_p(&join(&[shadow, ".git", "info"]), 0o777).map_err(f)?;
    write_mode(&join(&[shadow, ".git", "info", "exclude"]), EXCLUDES, 0o666)?;
    let tags = git.run(&["ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", "**/CACHEDIR.TAG"], None)?;
    let mut patterns: Vec<String> = Vec::new();
    for tag in tags.split('\0') {
        if !tag.contains('/') || tag.contains('\r') || tag.contains('\n') {
            continue;
        }
        let path = join2(cwd, tag);
        let ok = (|| -> Option<()> {
            let m = std::fs::symlink_metadata(&path).ok()?;
            if !m.is_file() || m.len() > 4096 {
                return None;
            }
            let content = std::fs::read(&path).ok()?;
            if !String::from_utf8_lossy(&content).starts_with("Signature: 8a477f597d28d172789f06886806bc55") {
                return None;
            }
            Some(())
        })();
        if ok.is_none() {
            continue;
        }
        let directory = &tag[..tag.len().saturating_sub("CACHEDIR.TAG".len())];
        let mut escaped = String::from("/");
        for c in directory.chars() {
            if matches!(c, '\\' | '*' | '?' | '[' | ']' | '#' | '!' | ' ') {
                escaped.push('\\');
            }
            escaped.push(c);
        }
        if !patterns.contains(&escaped) {
            patterns.push(escaped);
        }
    }
    write_mode(&join(&[shadow, ".git", "info", "exclude"]), &format!("{EXCLUDES}{}\n", patterns.join("\n")), 0o666)?;
    match read_head(git) {
        Ok(h) => Ok(h),
        Err(_) => {
            git.run(&["commit", "--no-verify", "--allow-empty", "-m", "checkpoint base"], None)?;
            read_head(git)
        }
    }
}

fn index_needs_rebuild(cwd: &str, git: &Git) -> G<bool> {
    let list = |args: &[&str]| -> G<Option<String>> {
        match git.run(args, None) {
            Ok(s) => Ok(Some(s)),
            Err(e) if e.timeout => Err(e),
            Err(_) => Ok(None),
        }
    };
    match list(&["ls-files", "--cached", "--ignored", "--exclude-standard", "-z"])? {
        None => return Ok(true),
        Some(s) if !s.is_empty() => return Ok(true),
        _ => {}
    }
    let staged = match list(&["ls-files", "--stage", "-z"])? {
        None => return Ok(true),
        Some(s) => s,
    };
    let mut parents: Vec<String> = Vec::new();
    for entry in staged.split('\0') {
        let tab = match entry.find('\t') {
            Some(t) => t,
            None => continue,
        };
        let path = &entry[tab + 1..];
        if entry.starts_with("160000 ") {
            if !exists(&join(&[cwd, path, ".git"])) {
                return Ok(true);
            }
            continue;
        }
        let mut from = 0;
        while let Some(i) = path[from..].find('/') {
            let slash = from + i;
            if slash > 0 {
                let p = path[..slash].to_string();
                if !parents.contains(&p) {
                    parents.push(p);
                }
            }
            from = slash + 1;
        }
    }
    for dir in parents {
        if exists(&join(&[cwd, &dir, ".git"])) {
            return Ok(true);
        }
    }
    Ok(false)
}

fn stage(cwd: &str, git: &Git) -> G<()> {
    if index_needs_rebuild(cwd, git)? {
        git.run(&["read-tree", "--empty"], None)?;
    }
    git.run(&["add", "-A", "--ignore-errors", "."], None)?;
    Ok(())
}

struct Commit {
    hash: String,
    advanced: bool,
    compacted: bool,
}

fn commit_all(cwd: &str, git: &Git, head: &Head, label: &str, pin: &str) -> G<Option<Commit>> {
    if let Err(e) = stage(cwd, git) {
        if e.timeout {
            return Err(e);
        }
        return Ok(None);
    }
    let tree = git.run(&["write-tree"], None)?.trim().to_string();
    let changed = tree != head.tree;
    let mut hash = head.hash.clone();
    if changed || head.base.is_none() {
        let base = match &head.base {
            Some(b) => b.clone(),
            None => git.run(&["rev-list", "--max-parents=0", "HEAD"], None)?.trim().to_string(),
        };
        let message = if changed { label.to_string() } else { git.run(&["show", "-s", "--format=%B", "HEAD"], None)?.trim().to_string() };
        hash = git.run(&["commit-tree", &tree, "-p", &base, "-m", &message], None)?.trim().to_string();
    }
    let advanced = hash != head.hash;
    let mut updates = String::new();
    if advanced {
        updates.push_str(&format!("update HEAD {hash} {}\n", head.hash));
    }
    if !pin.is_empty() {
        updates.push_str(&format!("update {} {hash}\n", live_ref(pin)));
    }
    if !updates.is_empty() {
        git.run(&["update-ref", "--stdin"], Some(&updates))?;
    }
    Ok(Some(Commit { hash, advanced, compacted: advanced && head.base.is_none() }))
}

fn collection_due(result: &Commit, git: &Git) -> bool {
    let freed = result.compacted;
    if !result.advanced && !freed {
        return false;
    }
    let commits = if result.advanced { 1 } else { 0 };
    let mut due = freed || commits >= 25;
    if !due {
        let counted = git.run(&["count-objects", "-v"], None).unwrap_or_default();
        if !counted.is_empty() {
            let field = |name: &str| -> f64 {
                for line in counted.split('\n') {
                    if let Some(rest) = line.strip_prefix(&format!("{name}: ")) {
                        if !rest.is_empty() && rest.bytes().all(|c| c.is_ascii_digit()) {
                            return rest.parse::<f64>().unwrap_or(0.0);
                        }
                    }
                }
                0.0
            };
            let new_data = field("size");
            due = field("count") >= 6700.0 || new_data >= 262144.0;
        }
    }
    due
}

fn collect_obsolete(git: &Git) {
    let ok = git.run(&["reflog", "expire", "--expire=now", "--all"], None).and_then(|_| git.run(&["gc", "--prune=now", "--quiet"], None));
    if ok.is_err() {
        warn("checkpoint cleanup deferred; the latest snapshot is preserved");
    }
}

fn folder_shadow(bot: &str, cwd: &str) -> Option<(String, String)> {
    let worktree = std::fs::canonicalize(resolve(&[cwd])).ok()?.to_string_lossy().into_owned();
    let shadow = shadow_dir(bot, &worktree);
    Some((worktree, shadow))
}

pub fn snapshot(bot: &str, cwd: &str, label: &str, pin: &str) -> Option<String> {
    if !git_available() || refusal_reason(cwd).is_some() {
        return None;
    }
    let (worktree, shadow) = folder_shadow(bot, cwd)?;
    let git = Git::new(&shadow, &worktree);
    let run = (|| -> G<Option<String>> {
        let head = ensure_shadow(&worktree, &git, &shadow)?;
        let result = match commit_all(&worktree, &git, &head, label, pin)? {
            None => return Ok(None),
            Some(r) => r,
        };
        if collection_due(&result, &git) {
            collect_obsolete(&git);
        }
        Ok(Some(result.hash))
    })();
    match run {
        Ok(v) => v,
        Err(e) => {
            if e.timeout {
                warn(&format!("workspace checkpoints disabled for bot {bot} in {worktree} this session: {}", e.message));
            } else {
                warn(&format!("workspace checkpoints disabled for bot {bot} this session: {}", e.message));
            }
            None
        }
    }
}

pub fn release(bot: &str, cwd: &str, pin: &str) {
    if !git_available() {
        return;
    }
    let worktree = match std::fs::canonicalize(resolve(&[cwd])) {
        Ok(w) => w.to_string_lossy().into_owned(),
        Err(e) => {
            let f = io_fail(&e, "lstat", &resolve(&[cwd]), None);
            warn(&format!("checkpoint pin not released for bot {bot}: {}", f.message));
            return;
        }
    };
    let shadow = shadow_dir(bot, &worktree);
    if !exists(&join(&[&shadow, ".git", "HEAD"])) {
        return;
    }
    let git = Git::new(&shadow, &worktree);
    let pinned = live_ref(pin);
    if let Err(e) = git.run(&["update-ref", "-d", &pinned], None) {
        warn(&format!("checkpoint pin not released for bot {bot}: {}", e.message));
    }
}

pub struct Diff {
    pub changed: Vec<String>,
    pub added: Vec<String>,
    pub deleted: Vec<String>,
}

pub fn diff_working_tree(bot: &str, cwd: &str, from: &str) -> Option<Diff> {
    if from.len() != 40 || !from.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c)) {
        return None;
    }
    if !git_available() || refusal_reason(cwd).is_some() {
        return None;
    }
    let (worktree, shadow) = folder_shadow(bot, cwd)?;
    let git = Git::new(&shadow, &worktree);
    let run = (|| -> G<Diff> {
        ensure_shadow(&worktree, &git, &shadow)?;
        stage(&worktree, &git)?;
        let out = git.run(&["diff", "--cached", "--name-status", "--no-renames", "-z", from], None)?;
        let mut diff = Diff { changed: Vec::new(), added: Vec::new(), deleted: Vec::new() };
        let fields: Vec<&str> = out.split('\0').filter(|f| !f.is_empty()).collect();
        let mut i = 0;
        while i + 1 < fields.len() {
            let status = fields[i];
            let path = fields[i + 1].to_string();
            if status.starts_with('A') {
                diff.added.push(path);
            } else if status.starts_with('D') {
                diff.deleted.push(path);
            } else {
                diff.changed.push(path);
            }
            i += 2;
        }
        Ok(diff)
    })();
    match run {
        Ok(d) => Some(d),
        Err(e) => {
            if e.timeout {
                warn(&format!("workspace checkpoints disabled for bot {bot} in {worktree} this session: {}", e.message));
            }
            None
        }
    }
}

pub fn diff_json(d: &Diff) -> String {
    let list = |items: &[String]| Json::Arr(std::rc::Rc::new(items.iter().map(|s| Json::str(s)).collect()));
    let o = json::obj(vec![("changed", list(&d.changed)), ("added", list(&d.added)), ("deleted", list(&d.deleted))]);
    json::stringify(&Json::Obj(o))
}
