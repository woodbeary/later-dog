use crate::json::{self, Json};
use crate::shared::{field, text};
use crate::util::*;

pub const CHECKOUT_LOCK: &str = "checkout.lock";
pub const CHECKOUT_HOLDER: &str = "checkout.holder.json";
pub const LOCK_CONFLICT_EXIT: i32 = 74;
pub const LOCK_TRY_SECONDS: u64 = 15;
pub const BUSY_PREFIX: &str = "Another checkout still holds this working folder: ";

#[derive(Debug, Clone, PartialEq)]
pub struct Holder {
    pub pid: u32,
    pub program: String,
    pub action: String,
    pub started_at: f64,
}

pub fn checkout_lock_args(lock_file: &str, wait_seconds: u64) -> Vec<String> {
    vec![
        "--exclusive".into(),
        "--close".into(),
        "--timeout".into(),
        wait_seconds.to_string(),
        "--conflict-exit-code".into(),
        LOCK_CONFLICT_EXIT.to_string(),
        lock_file.into(),
    ]
}

pub fn lock_try_seconds(remaining_ms: f64) -> u64 {
    let seconds = (remaining_ms / 1000.0).ceil();
    if seconds.is_nan() || seconds < 1.0 {
        1
    } else if seconds > LOCK_TRY_SECONDS as f64 {
        LOCK_TRY_SECONDS
    } else {
        seconds as u64
    }
}

pub fn program_name(path: &str) -> String {
    let name: String = basename(path).chars().filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '+' | '-')).take(40).collect();
    if name.is_empty() {
        "unknown".into()
    } else {
        name
    }
}

pub fn holder_now(action: &str) -> Holder {
    let exe = std::env::current_exe().map(|p| p.to_string_lossy().to_string()).unwrap_or_default();
    Holder { pid: std::process::id(), program: program_name(&exe), action: action.to_string(), started_at: now_ms() }
}

fn holder_json(holder: &Holder) -> String {
    json::stringify(&Json::Obj(json::obj(vec![
        ("pid", Json::Num(holder.pid as f64)),
        ("program", Json::str(&holder.program)),
        ("action", Json::str(&holder.action)),
        ("startedAt", Json::Num(holder.started_at)),
    ])))
}

pub fn write_holder(dir: &str, holder: &Holder) {
    let file = join2(dir, CHECKOUT_HOLDER);
    let temporary = format!("{file}.{}", holder.pid);
    let written = {
        use std::os::unix::fs::OpenOptionsExt;
        std::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(&temporary).and_then(|mut f| {
            use std::io::Write;
            f.write_all(format!("{}\n", holder_json(holder)).as_bytes())
        })
    };
    if written.is_ok() {
        let _ = std::fs::rename(&temporary, &file);
    }
}

pub fn remove_holder(dir: &str, pid: u32) {
    if let Some(held) = read_holder(dir) {
        if held.pid != pid {
            return;
        }
    }
    let _ = rm_force(&join2(dir, CHECKOUT_HOLDER));
}

pub fn read_holder(dir: &str) -> Option<Holder> {
    let raw = std::fs::read_to_string(join2(dir, CHECKOUT_HOLDER)).ok()?;
    let parsed = json::parse(&raw).ok()?;
    let o = parsed.as_obj()?;
    let pid = match field(o, "pid") {
        Some(Json::Num(n)) if n.fract() == 0.0 && n > 1.0 && n <= u32::MAX as f64 => n as u32,
        _ => return None,
    };
    let program = text(o, "program")?;
    let action = text(o, "action")?;
    let started_at = match field(o, "startedAt") {
        Some(Json::Num(n)) if n.is_finite() => n,
        _ => return None,
    };
    let action: String = action.chars().filter(|c| c.is_ascii_lowercase() || *c == '-').take(24).collect();
    Some(Holder { pid, program: program_name(&program), action, started_at })
}

pub fn pid_alive(pid: u32) -> bool {
    if unsafe { libc::kill(pid as libc::pid_t, 0) } == 0 {
        return true;
    }
    std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
}

pub fn live_holder(dir: &str, alive: impl Fn(u32) -> bool) -> Option<Holder> {
    read_holder(dir).filter(|h| alive(h.pid))
}

pub fn clock_time(at: f64) -> String {
    let day_ms = 86_400_000.0;
    let into_day = ((at % day_ms) + day_ms) % day_ms;
    let total_minutes = (into_day / 60_000.0).floor() as u64;
    let hours = total_minutes / 60;
    let minutes = total_minutes % 60;
    let twelve = if hours % 12 == 0 { 12 } else { hours % 12 };
    format!("{twelve}:{minutes:02} {} UTC", if hours < 12 { "AM" } else { "PM" })
}

pub fn holder_phrase(holder: Option<&Holder>, now: f64) -> String {
    match holder {
        None => "no live holder is recorded".into(),
        Some(h) => {
            let minutes = ((now - h.started_at) / 60_000.0).floor().max(0.0) as u64;
            format!("held by {} since {} (pid {}, {}, {} min)", h.program, clock_time(h.started_at), h.pid, h.action, minutes)
        }
    }
}

pub fn busy_message(path: &str, holder: Option<&Holder>, now: f64) -> String {
    format!("{BUSY_PREFIX}{path}; {}", holder_phrase(holder, now))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> String {
        let dir = std::env::temp_dir().join(format!("laterdog-holder-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir.to_string_lossy().to_string()
    }

    #[test]
    fn the_lock_closes_its_descriptor_for_the_command() {
        let args = checkout_lock_args("/w/checkout.lock", 15);
        assert!(args.contains(&"--close".to_string()));
        assert_eq!(args.last().unwrap(), "/w/checkout.lock");
    }

    #[test]
    fn each_try_waits_at_most_fifteen_seconds_and_at_least_one() {
        assert_eq!(lock_try_seconds(120_000.0), 15);
        assert_eq!(lock_try_seconds(2_500.0), 3);
        assert_eq!(lock_try_seconds(-5.0), 1);
    }

    #[test]
    fn the_holder_record_is_written_read_back_and_removed() {
        let dir = scratch("cycle");
        let holder = Holder { pid: std::process::id(), program: "laterdog-folder".into(), action: "locked".into(), started_at: 1_796_590_920_000.0 };
        write_holder(&dir, &holder);
        assert_eq!(read_holder(&dir), Some(holder.clone()));
        assert_eq!(live_holder(&dir, pid_alive), Some(holder.clone()));
        remove_holder(&dir, holder.pid + 1);
        assert!(read_holder(&dir).is_some());
        remove_holder(&dir, holder.pid);
        assert!(read_holder(&dir).is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_holder_whose_process_is_gone_is_not_reported() {
        let dir = scratch("stale");
        write_holder(&dir, &Holder { pid: 4_000_000, program: "node".into(), action: "locked".into(), started_at: 0.0 });
        assert!(read_holder(&dir).is_some());
        assert!(live_holder(&dir, |_| false).is_none());
        assert_eq!(busy_message("/w/a", live_holder(&dir, |_| false).as_ref(), 0.0), "Another checkout still holds this working folder: /w/a; no live holder is recorded");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_busy_message_names_the_holder_like_the_node_tool() {
        let holder = Holder { pid: 1234, program: "node".into(), action: "locked".into(), started_at: 1_796_590_920_000.0 };
        assert_eq!(
            busy_message("/w/a", Some(&holder), 1_796_590_920_000.0 + 192.5 * 60_000.0),
            "Another checkout still holds this working folder: /w/a; held by node since 9:02 PM UTC (pid 1234, locked, 192 min)"
        );
        assert_eq!(clock_time(0.0), "12:00 AM UTC");
    }
}
