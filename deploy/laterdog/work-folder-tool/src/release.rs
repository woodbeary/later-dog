use crate::files::*;
use crate::json::{self, spread, Json, Obj};
use crate::shared::*;
use crate::sync::*;
use crate::util::*;
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::{Duration, Instant};

const IDLE_SCRIPT: &str = "import glob,os,sys\nroot=sys.argv[1]\ndef below(value):\n return value==root or value.startswith(root+\"/\")\nfor process in glob.glob(\"/proc/[0-9]*\"):\n try:\n  for ref in [process+\"/cwd\",process+\"/root\",*glob.glob(process+\"/fd/*\")]:\n   try:\n    if below(os.readlink(ref)): sys.exit(73)\n   except FileNotFoundError: pass\n  with open(process+\"/maps\") as rows:\n   for row in rows:\n    fields=row.rstrip(\"\\n\").split(None,5)\n    if len(fields)==6 and below(fields[5]): sys.exit(73)\n except (FileNotFoundError,ProcessLookupError): pass";

fn run_timed(mut cmd: Command, limit: Duration) -> bool {
    let mut child = match cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn() {
        Ok(c) => c,
        Err(_) => return false,
    };
    let start = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return status.success(),
            Ok(None) => {
                if start.elapsed() > limit {
                    let _ = child.kill();
                    let _ = child.wait();
                    return false;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            Err(_) => return false,
        }
    }
}

pub fn assert_project_closed(path: &str) -> R<()> {
    if let Ok(check) = std::env::var("LATERDOG_FOLDER_TEST_CLOSED_CHECK") {
        let out = Command::new(&check).arg(path).stdin(Stdio::null()).output();
        return match out {
            Ok(o) if o.status.success() => Ok(()),
            Ok(o) => fail(String::from_utf8_lossy(&o.stderr).trim().to_string()),
            Err(e) => fail(e.to_string()),
        };
    }
    if !cfg!(target_os = "linux") {
        return fail("Guest process ownership is unavailable.");
    }
    let owned = unsafe { libc::getuid() } == 0;
    let mut cmd = if owned { Command::new("python3") } else { Command::new("sudo") };
    if !owned {
        cmd.args(["-n", "python3"]);
    }
    cmd.args(["-c", IDLE_SCRIPT, path]);
    if run_timed(cmd, Duration::from_secs(30)) {
        Ok(())
    } else {
        fail("Close files and processes using the shared project before changing access.")
    }
}

fn release_name_ok(name: &str) -> bool {
    let rest = match name.strip_prefix(".laterdog-release-") {
        Some(r) => r,
        None => return false,
    };
    rest.len() == 36 && rest.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c) || c == b'-')
}

fn journal_text(held: &str, uri: &str, guest: &str, verified: bool) -> String {
    let mut s = String::from("{\"held\":");
    json::quote(&mut s, held);
    s.push_str(",\"uri\":");
    json::quote(&mut s, uri);
    s.push_str(",\"guest\":");
    json::quote(&mut s, guest);
    s.push_str(&format!(",\"verified\":{verified}}}"));
    s
}

pub fn release_guest_project(path: &str, state: &str, uri: &str, guest: &str, data_root: &str) -> R<()> {
    let progress = Arc::new(Progress::new(false));
    let uri_ok = url::Url::parse(uri).map_err(|_| failure("Invalid URL"));
    let name_ok = {
        let b = basename(path);
        let bytes = b.as_bytes();
        !bytes.is_empty() && bytes.len() <= 128 && bytes[0].is_ascii_alphanumeric() && bytes.iter().all(|c| c.is_ascii_alphanumeric() || *c == b'_' || *c == b'.' || *c == b'-')
    };
    if dirname(path) != data_root || !name_ok || !uri_ok?.path().ends_with(&format!("/project-{}", folder_hash(path))) {
        return fail("Invalid shared project release.");
    }
    let dir = guest_folder_dir(path, state)?;
    let identity = join2(&dir, "grant.json");
    let checkpoint = join2(&dir, "checked.json");
    let journal = join2(&dir, "release.json");
    if !exists(&identity) && !exists(&journal) {
        return Ok(());
    }
    let binding = if exists(&identity) { Some(read_obj(&identity)?) } else { None };
    if let Some(b) = &binding {
        let g = binding_grant(b)?;
        if text(b, "path").as_deref() != Some(path) || text(&g, "baseUrl").as_deref() != Some(uri) || text(&g, "guestId").as_deref() != Some(guest) {
            return fail("Shared project belongs to a different computer.");
        }
    }
    let held: String;
    let mut verified;
    if exists(&journal) {
        let row = read_obj(&journal)?;
        if text(&row, "uri").as_deref() != Some(uri) || text(&row, "guest").as_deref() != Some(guest) {
            return fail("Shared project release belongs to a different computer.");
        }
        held = text(&row, "held").unwrap_or_default();
        verified = field(&row, "verified").is_some_and(|v| v.truthy());
        if dirname(&held) != data_root || !release_name_ok(&basename(&held)) {
            return fail("Invalid shared project recovery record.");
        }
    } else {
        let b = match &binding {
            Some(b) if exists(&checkpoint) && realpath(path)? == path => b.clone(),
            _ => return fail("The registered project is unavailable."),
        };
        assert_project_closed(path)?;
        sync_folder(&b, state, progress.clone(), data_root, false)?;
        held = join2(data_root, &format!(".laterdog-release-{}", random_uuid()));
        write_atomic(&journal, &journal_text(&held, uri, guest, false), 0o600)?;
        verified = false;
    }
    if exists(path) && !verified {
        if exists(&held) || realpath(path)? != path {
            return fail("Shared project changed while finishing its checkpoint.");
        }
        assert_project_closed(path)?;
        rename(path, &held)?;
    }
    if !verified && exists(&held) {
        let attempt = (|| -> R<()> {
            if realpath(&held)? != held {
                return fail("Shared project identity changed.");
            }
            assert_project_closed(&held)?;
            let saved = read_obj(&checkpoint)?;
            let stat = lstat(&held)?;
            let current = visit_folder(&held, &VisitOptions { known: None, reference: None, aliases: None, link_for: &default_link }, &progress)?;
            let files = match field(&saved, "files") {
                Some(Json::Arr(a)) => a,
                _ => return fail("Cannot read properties of undefined (reading 'length')"),
            };
            let root_ok = text(&saved, "rootId").as_deref() == Some(format!("{}:{}", stat.dev, stat.ino).as_str());
            let all_match = files.iter().all(|f| {
                let fo = match f.as_obj() {
                    Some(o) => o.clone(),
                    None => return false,
                };
                let p = field(&fo, "entry").and_then(|e| e.as_obj().map(path_of)).unwrap_or_default();
                let st = text(&fo, "stamp");
                match (current.stamps.get(&p), st.as_deref()) {
                    (None, None) => true,
                    (Some(c), Some(s)) => c == s,
                    _ => false,
                }
            });
            if !root_ok || current.stamps.len() != files.len() || !all_match {
                return fail("Working files changed after checkpoint.");
            }
            assert_project_closed(&held)?;
            write_atomic(&journal, &journal_text(&held, uri, guest, true), 0o600)?;
            Ok(())
        })();
        match attempt {
            Ok(()) => verified = true,
            Err(e) => {
                if !exists(path) && exists(&held) {
                    rename(&held, path)?;
                    rm_force(&journal)?;
                }
                return Err(e);
            }
        }
    }
    if !verified {
        return fail("The saved project release could not be verified.");
    }
    rm_force(&held)?;
    rm_force(&checkpoint)?;
    rm_force(&join2(&dir, "rebuilding.json"))?;
    rm_force(&identity)?;
    rm_force(&journal)?;
    Ok(())
}

pub fn project_dependents(path: &str, state: &str) -> R<Vec<(String, String)>> {
    if !exists(state) {
        return Ok(Vec::new());
    }
    let mut out = Vec::new();
    for name in read_dir_names(state)? {
        if !valid_hash(&name) {
            continue;
        }
        let file = join(&[state, &name, "grant.json"]);
        if !exists(&file) {
            continue;
        }
        let binding = read_obj(&file)?;
        if guest_folder_dir(&binding_path(&binding), state)? != resolve(&[state, &name]) {
            return fail("Working folder identity changed.");
        }
        let projects = match field(&binding, "linkProjects") {
            Some(Json::Arr(a)) => a.as_ref().clone(),
            _ => Vec::new(),
        };
        let aliases = match field(&binding, "aliases") {
            Some(Json::Arr(a)) => a.as_ref().clone(),
            _ => Vec::new(),
        };
        let linked = projects.iter().any(|p| p.as_str() == Some(path));
        let aliased = aliases.iter().any(|a| a.as_obj().and_then(|o| text(o, "target")).as_deref() == Some(path));
        if !linked && !aliased {
            continue;
        }
        let next = spread(&binding);
        let kept_projects: Vec<Json> = projects.into_iter().filter(|p| p.as_str() != Some(path)).collect();
        let kept_aliases: Vec<Json> = aliases.into_iter().filter(|a| a.as_obj().and_then(|o| text(o, "target")).as_deref() != Some(path)).collect();
        set(&next, "linkProjects", Json::Arr(std::rc::Rc::new(kept_projects)));
        set(&next, "aliases", Json::Arr(std::rc::Rc::new(kept_aliases)));
        out.push((binding_path(&next), json::stringify(&Json::Obj(next))));
    }
    Ok(out)
}

