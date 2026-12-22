mod batch;
mod checkpoints;
mod files;
mod holder;
mod json;
mod release;
mod shared;
mod store;
mod survivors;
mod sync;
mod util;

use holder::*;
use json::Json;
use shared::{field, text};
use std::io::{Read, Write};
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::{Duration, Instant};
use sync::*;
use util::*;

const LOCK_WAIT: Duration = Duration::from_secs(120);
const ASKED_AT_ENV: &str = "LATERDOG_FOLDER_ASKED_MS";

fn lock_wait_ms(asked: Option<String>, now: f64) -> f64 {
    asked.and_then(|value| value.parse::<f64>().ok()).filter(|at| at.is_finite() && *at <= now).map(|at| now - at).unwrap_or(0.0)
}

fn data_root() -> String {
    std::env::var("LATERDOG_FOLDER_DATA_ROOT").unwrap_or_else(|_| "/data".to_string())
}

fn out(line: &str) {
    let mut stdout = std::io::stdout();
    let _ = stdout.write_all(format!("{line}\n").as_bytes());
    let _ = stdout.flush();
}

fn base64url(input: &str) -> Vec<u8> {
    let value = |c: u8| -> Option<u32> {
        match c {
            b'A'..=b'Z' => Some((c - b'A') as u32),
            b'a'..=b'z' => Some((c - b'a' + 26) as u32),
            b'0'..=b'9' => Some((c - b'0' + 52) as u32),
            b'-' | b'+' => Some(62),
            b'_' | b'/' => Some(63),
            _ => None,
        }
    };
    let digits: Vec<u32> = input.bytes().take_while(|c| *c != b'=').filter_map(value).collect();
    let mut bytes = Vec::new();
    for group in digits.chunks(4) {
        match group.len() {
            4 => {
                let n = (group[0] << 18) | (group[1] << 12) | (group[2] << 6) | group[3];
                bytes.extend_from_slice(&[(n >> 16) as u8, (n >> 8) as u8, n as u8]);
            }
            3 => {
                let n = (group[0] << 18) | (group[1] << 12) | (group[2] << 6);
                bytes.extend_from_slice(&[(n >> 16) as u8, (n >> 8) as u8]);
            }
            2 => {
                let n = (group[0] << 18) | (group[1] << 12);
                bytes.push((n >> 16) as u8);
            }
            _ => {}
        }
    }
    bytes
}

enum Skip {
    Busy(String),
    Gone(String),
}

fn run_locked(path: &str, state: &str, input: &str, action: &str) -> Result<(), Result<Skip, Fail>> {
    let dir = guest_folder_dir(path, state).map_err(Err)?;
    mkdir_p(&dir, 0o700).map_err(Err)?;
    let give_up = Instant::now() + LOCK_WAIT;
    let exe = std::env::current_exe().map_err(|e| Err(failure(e.to_string())))?;
    let asked = format!("{}", now_ms());
    loop {
        let remaining = give_up.saturating_duration_since(Instant::now()).as_millis() as f64;
        let mut child = Command::new("flock")
            .args(checkout_lock_args(&join2(&dir, CHECKOUT_LOCK), lock_try_seconds(remaining)))
            .arg(&exe)
            .args([action, path, state])
            .env(ASKED_AT_ENV, &asked)
            .stdin(Stdio::piped())
            .stdout(Stdio::inherit())
            .stderr(Stdio::inherit())
            .spawn()
            .map_err(|e| Err(failure(format!("spawn flock {}", io_fail(&e, "spawn", "flock", None).code.unwrap_or_default()))))?;
        if let Some(mut stdin) = child.stdin.take() {
            let _ = stdin.write_all(input.as_bytes());
        }
        let status = child.wait().map_err(|e| Err(failure(e.to_string())))?;
        let code = status.code();
        if code == Some(0) {
            return Ok(());
        }
        if code == Some(FOLDER_GONE_EXIT) {
            return Err(Ok(Skip::Gone(path.to_string())));
        }
        if code != Some(LOCK_CONFLICT_EXIT) {
            return Err(Err(failure("Working folder checkout did not complete")));
        }
        if Instant::now() >= give_up {
            return Err(Ok(Skip::Busy(busy_message(path, live_holder(&dir, pid_alive).as_ref(), now_ms()))));
        }
    }
}

fn locked(path: &str, state: &str, input: &str, action: &str) -> R<()> {
    match run_locked(path, state, input, action) {
        Ok(()) => Ok(()),
        Err(Ok(Skip::Busy(message))) => fail(message),
        Err(Ok(Skip::Gone(p))) => coded(&format!("The assigned working folder is deleted or was never published in durable storage: {p}"), FOLDER_GONE),
        Err(Err(e)) => Err(e),
    }
}

fn read_stdin() -> R<String> {
    let mut input = String::new();
    let mut buf = [0u8; 65536];
    let mut stdin = std::io::stdin();
    loop {
        let n = stdin.read(&mut buf).map_err(|e| failure(e.to_string()))?;
        if n == 0 {
            break;
        }
        input.push_str(&String::from_utf8_lossy(&buf[..n]));
        if json::utf16_len(&input) > 32768 {
            return fail("Working folder capability is too large");
        }
    }
    Ok(input)
}

fn turn_files(encoded: &str) -> R<()> {
    let request = json::parse(&String::from_utf8_lossy(&base64url(encoded))).map_err(failure)?;
    let r = match request.as_obj() {
        Some(o) => o.clone(),
        None => return fail("Cannot read properties of null (reading 'root')"),
    };
    let root = text(&r, "root").unwrap_or_default();
    let cwd = text(&r, "cwd").unwrap_or_default();
    let bot = text(&r, "botId").unwrap_or_default();
    let value = text(&r, "value").unwrap_or_default();
    let op = text(&r, "op").unwrap_or_default();
    guest_folder_dir(&root, ENGINE_FOLDER_STATE)?;
    let tail = relative(&root, &cwd);
    let bot_ok = {
        let b = bot.as_bytes();
        !b.is_empty() && b.len() <= 128 && b[0].is_ascii_alphanumeric() && b.iter().all(|c| c.is_ascii_alphanumeric() || *c == b'_' || *c == b'-')
    };
    if !bot_ok || cwd != resolve(&[&cwd]) || tail == ".." || tail.starts_with("../") || json::utf16_len(&value) > 256 {
        return fail("Invalid working folder checkpoint");
    }
    let result = match op.as_str() {
        "take" => {
            let label = match field(&r, "label") {
                Some(Json::Str(s)) => s,
                Some(Json::Null) | None => "turn".to_string(),
                Some(other) => json::stringify(&other),
            };
            match checkpoints::snapshot(&bot, &cwd, &label, &value) {
                Some(h) => json::stringify(&Json::Str(h)),
                None => "null".into(),
            }
        }
        "diff" if value.len() == 40 && value.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c)) => {
            match checkpoints::diff_working_tree(&bot, &cwd, &value) {
                Some(d) => checkpoints::diff_json(&d),
                None => "null".into(),
            }
        }
        "release" => {
            checkpoints::release(&bot, &cwd, &value);
            "null".into()
        }
        _ => return fail("Invalid working folder checkpoint operation"),
    };
    out(&format!("{{\"result\":{result}}}"));
    Ok(())
}

fn main_inner(args: &[String]) -> R<()> {
    let action = args.get(1).map(|s| s.as_str()).unwrap_or("");
    let path = args.get(2).cloned().unwrap_or_default();
    let state = args.get(3).cloned().unwrap_or_else(|| ENGINE_FOLDER_STATE.to_string());
    if action == "release-member" && !path.is_empty() {
        let expected = json::parse(&String::from_utf8_lossy(&base64url(args.get(4).map(|s| s.as_str()).unwrap_or("")))).map_err(failure)?;
        for (dependent, binding) in release::project_dependents(&path, &state)? {
            locked(&dependent, &state, &binding, "locked")?;
        }
        let input = format!("{{\"release\":{}}}", json::stringify(&expected));
        return locked(&path, &state, &input, "locked");
    }
    if action == "retire-empty" && !path.is_empty() {
        match retire_empty(&path, &state, false, Arc::new(Progress::new(false))) {
            Ok(true) => out("{\"ok\":true}"),
            Ok(false) => out("{\"ok\":false,\"errno\":\"EIO\"}"),
            Err(e) => out(&format!("{{\"ok\":false,\"errno\":{}}}", json::stringify(&Json::str(e.code.as_deref().unwrap_or("EIO"))))),
        }
        return Ok(());
    }
    if action == "turn-files" && !path.is_empty() && path.len() <= 16000 && path.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-') {
        return turn_files(&path);
    }
    if action == "flush-all" {
        if !exists(&state) {
            return Ok(());
        }
        let mut unsaved = None;
        for name in read_dir_names(&state)? {
            if !valid_hash(&name) {
                continue;
            }
            let file = join(&[&state, &name, "grant.json"]);
            if !exists(&file) {
                continue;
            }
            if let Err(e) = flush_registered(&file, &name, &state) {
                let _ = std::io::stderr().write_all(format!("could not save the working folder registered at {file}\n").as_bytes());
                unsaved.get_or_insert(e);
            }
        }
        return unsaved.map_or(Ok(()), Err);
    }
    if !["locked", "save-locked", "hydrate", "checkpoint"].contains(&action) || path.is_empty() {
        return fail("Unknown working folder operation");
    }
    let input = read_stdin()?;
    if action == "locked" || action == "save-locked" {
        let dir = guest_folder_dir(&path, &state)?;
        write_holder(&dir, &holder_now(action));
        let result = locked_sync(action, &path, &state, &input);
        remove_holder(&dir, std::process::id());
        result
    } else {
        locked(&path, &state, &input, "locked")
    }
}

fn flush_registered(file: &str, name: &str, state: &str) -> R<()> {
    let binding = read_obj(file)?;
    let bpath = binding_path(&binding);
    if guest_folder_dir(&bpath, state)? != join2(state, name) {
        return fail("Invalid guest working folder registration");
    }
    match run_locked(&bpath, state, "", "save-locked") {
        Ok(()) => {}
        Err(Ok(Skip::Busy(_))) => {
            let _ = std::io::stderr().write_all(format!("skipped a working folder another checkout holds; its saved copy stays in durable storage: {bpath}\n").as_bytes());
        }
        Err(Ok(Skip::Gone(_))) => {
            let _ = std::io::stderr().write_all(format!("skipped a working folder that is deleted or was never published in durable storage, so there is nothing to save it into: {bpath}\n").as_bytes());
        }
        Err(Err(e)) => return Err(e),
    }
    Ok(())
}

fn locked_sync(action: &str, path: &str, state: &str, input: &str) -> R<()> {
    let file = join2(&guest_folder_dir(&path, &state)?, "grant.json");
    if input.is_empty() {
        if !exists(&file) {
            return Ok(());
        }
        if lstat_or_none(&path)?.is_none() && retire_empty(&path, &state, true, Arc::new(Progress::new(false)))? {
            return Ok(());
        }
    }
    let payload = if input.is_empty() { None } else { Some(json::parse(&input).map_err(failure)?) };
    let release = payload.as_ref().and_then(|p| p.as_obj()).and_then(|o| field(o, "release")).filter(|r| r.truthy());
    if let Some(r) = release {
        let ro = r.as_obj().cloned();
        let uri = ro.as_ref().and_then(|o| text(o, "uri")).unwrap_or_default();
        let guest = ro.as_ref().and_then(|o| text(o, "guest")).unwrap_or_default();
        release::release_guest_project(&path, &state, &uri, &guest, &data_root())?;
        out("{\"released\":true}");
        return Ok(());
    }
    let binding = match &payload {
        Some(p) => {
            let o = p.as_obj().cloned();
            let get = |k: &str| o.as_ref().and_then(|o| field(o, k));
            let grant = match get("grant") {
                Some(g) if !matches!(g, Json::Null) => g,
                _ => p.clone(),
            };
            let mut pairs: Vec<(&str, Json)> = vec![("path", Json::str(&path)), ("grant", grant)];
            if let Some(a) = get("aliases") {
                pairs.push(("aliases", a));
            }
            if let Some(l) = get("linkProjects") {
                pairs.push(("linkProjects", l));
            }
            json::obj(pairs)
        }
        None => read_obj(&file)?,
    };
    let progress = Arc::new(Progress::new(true));
    let mut receipt = sync_folder(&binding, &state, progress, &data_root(), action == "save-locked")?;
    receipt.phases.lock = lock_wait_ms(std::env::var(ASKED_AT_ENV).ok(), now_ms());
    out(&receipt.text());
    Ok(())
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if let Err(e) = main_inner(&args) {
        let _ = std::io::stderr().write_all(format!("{}\n", e.message).as_bytes());
        std::process::exit(if e.code.as_deref() == Some(FOLDER_GONE) { FOLDER_GONE_EXIT } else { 1 });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lock_wait_counts_from_when_the_checkout_was_asked_for() {
        assert_eq!(lock_wait_ms(Some("1000".into()), 1250.0), 250.0);
        assert_eq!(lock_wait_ms(None, 1250.0), 0.0);
        assert_eq!(lock_wait_ms(Some("later".into()), 1250.0), 0.0);
        assert_eq!(lock_wait_ms(Some("2000".into()), 1250.0), 0.0);
    }

    #[test]
    fn a_receipt_names_each_phase_in_whole_milliseconds() {
        let receipt = Receipt {
            revision: Json::Num(3.0),
            manifest: "m".into(),
            changed: true,
            phases: Phases { lock: 0.4, manifest: 12.6, visit: 3200.0, upload: 1_080_000.2, publish: 7.0, apply: f64::NAN },
        };
        assert_eq!(
            receipt.text(),
            "{\"revision\":3,\"manifest\":\"m\",\"changed\":true,\"phasesMs\":{\"lock\":0,\"manifest\":13,\"visit\":3200,\"upload\":1080000,\"publish\":7,\"apply\":0}}"
        );
    }

    #[test]
    fn a_timed_phase_adds_up_across_calls() {
        let mut slot = 5.0;
        let value = Phases::time(&mut slot, || 7);
        assert_eq!(value, 7);
        assert!(slot >= 5.0);
    }
}
