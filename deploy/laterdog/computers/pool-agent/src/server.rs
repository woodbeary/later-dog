use crate::engines::{self, Frame, OpenError, Shared, Wrote};
use crate::guard::{self, Key, Refusals};
use crate::replay::{numbered_frame, numbered_input};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{ErrorKind, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::os::fd::AsRawFd;
use std::sync::atomic::Ordering;
use std::sync::mpsc::TryRecvError;
use std::sync::Arc;
use std::thread;
use std::time::{Duration, Instant};
use tungstenite::handshake::derive_accept_key;
use tungstenite::protocol::Role;
use tungstenite::{Error as WsError, Message, WebSocket};

const HEAD_MAX: usize = 16 * 1024;
const BODY_MAX: usize = 1024 * 1024;
const PING_EVERY: Duration = Duration::from_secs(15);

struct Request {
    method: String,
    path: String,
    query: HashMap<String, String>,
    headers: HashMap<String, String>,
    body: Vec<u8>,
}

fn read_request(stream: &mut TcpStream) -> Option<Request> {
    let mut buffer = Vec::new();
    let mut chunk = [0u8; 4096];
    let end = loop {
        let read = stream.read(&mut chunk).ok()?;
        if read == 0 {
            return None;
        }
        buffer.extend_from_slice(&chunk[..read]);
        if let Some(at) = buffer.windows(4).position(|window| window == b"\r\n\r\n") {
            break at;
        }
        if buffer.len() > HEAD_MAX {
            return None;
        }
    };
    let head = String::from_utf8_lossy(&buffer[..end]).to_string();
    let mut lines = head.split("\r\n");
    let mut first = lines.next()?.split(' ');
    let method = first.next()?.to_string();
    let (path, query) = split_target(first.next()?);
    let headers: HashMap<String, String> = lines
        .filter_map(|line| line.split_once(':'))
        .map(|(name, value)| (name.trim().to_ascii_lowercase(), value.trim().to_string()))
        .collect();
    let length: usize = headers.get("content-length").and_then(|value| value.parse().ok()).unwrap_or(0);
    if length > BODY_MAX {
        return None;
    }
    let mut body = buffer[end + 4..].to_vec();
    while body.len() < length {
        let read = stream.read(&mut chunk).ok()?;
        if read == 0 {
            return None;
        }
        body.extend_from_slice(&chunk[..read]);
    }
    body.truncate(length);
    Some(Request { method, path, query, headers, body })
}

fn split_target(target: &str) -> (String, HashMap<String, String>) {
    let (path, query) = target.split_once('?').unwrap_or((target, ""));
    let pairs = query.split('&').filter_map(|pair| pair.split_once('=')).map(|(name, value)| (name.to_string(), value.to_string())).collect();
    (path.to_string(), pairs)
}

fn resume_from(query: &HashMap<String, String>) -> Option<u64> {
    query.get("from").filter(|value| !value.is_empty() && value.len() <= 20 && value.bytes().all(|byte| byte.is_ascii_digit())).and_then(|value| value.parse().ok())
}

fn cut_after(cut_ms: u64, id: u64) -> Option<Instant> {
    if cut_ms == 0 {
        return None;
    }
    let jitter = (engines::now_ms() ^ id.wrapping_mul(0x9e37_79b9_7f4a_7c15)) % cut_ms;
    Some(Instant::now() + Duration::from_millis(cut_ms / 2 + jitter))
}

fn cut(socket: WebSocket<TcpStream>) {
    let linger = libc::linger { l_onoff: 1, l_linger: 0 };
    unsafe {
        libc::setsockopt(socket.get_ref().as_raw_fd(), libc::SOL_SOCKET, libc::SO_LINGER, &linger as *const libc::linger as *const libc::c_void, std::mem::size_of::<libc::linger>() as libc::socklen_t);
    }
    drop(socket);
}

fn respond(stream: &mut TcpStream, status: u16, body: &Value) {
    let text = body.to_string();
    let reason = match status {
        200 => "OK",
        201 => "Created",
        401 => "Unauthorized",
        400 => "Bad Request",
        404 => "Not Found",
        405 => "Method Not Allowed",
        503 => "Service Unavailable",
        _ => "Error",
    };
    let _ = write!(stream, "HTTP/1.1 {status} {reason}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{text}", text.len());
}

fn refusal(code: &str, message: &str) -> Value {
    json!({ "error": { "code": code, "message": message } })
}

fn strings(value: &Value) -> Option<Vec<String>> {
    value.as_array()?.iter().map(|item| item.as_str().map(str::to_string)).collect()
}

fn pairs(value: Option<&Value>) -> Option<Vec<(String, String)>> {
    match value {
        None | Some(Value::Null) => Some(Vec::new()),
        Some(Value::Object(map)) => map.iter().map(|(name, item)| item.as_str().map(|text| (name.clone(), text.to_string()))).collect(),
        Some(_) => None,
    }
}

fn open(shared: &Shared, request: &Request) -> (u16, Value) {
    let Ok(body) = serde_json::from_slice::<Value>(&request.body) else { return (400, refusal("invalid_body", "The body must be JSON.")) };
    let Some(chat) = body.get("chat").and_then(Value::as_str) else { return (400, refusal("invalid_chat", "chat is required.")) };
    let Some(command) = body.get("command").and_then(strings) else { return (400, refusal("invalid_command", "command must be a list of strings.")) };
    let Some(env) = pairs(body.get("env")) else { return (400, refusal("invalid_env", "env must map names to strings.")) };
    match engines::open(shared, chat, &command, &env) {
        Ok((status, engine)) => (status, json!({ "engine": engine })),
        Err(OpenError::Invalid(message)) => (400, refusal("invalid_engine", &message)),
        Err(OpenError::Full(message)) => (503, refusal("host_full", &message)),
        Err(OpenError::Failed(message)) => (500, refusal("engine_failed", &message)),
    }
}

fn chat_path<'a>(path: &'a str, suffix: &str) -> Option<&'a str> {
    let chat = path.strip_prefix("/engines/")?.strip_suffix(suffix)?;
    (!chat.contains('/') && engines::valid_chat(chat)).then_some(chat)
}

pub struct Gate {
    pub key: Key,
    pub refusals: Refusals,
    pub hidden: Vec<String>,
    pub networks: bool,
}

impl Gate {
    fn view(&self) -> Value {
        json!({
            "keyed": true,
            "hiddenProcesses": self.hidden,
            "chatNetworks": self.networks,
            "refusedInside": self.refusals.inside.load(Ordering::Relaxed),
            "refusedKey": self.refusals.key.load(Ordering::Relaxed),
        })
    }
}

fn serve_one(shared: Shared, gate: &Gate, mut stream: TcpStream) {
    let Some(request) = read_request(&mut stream) else { return };
    if !gate.key.admits(request.headers.get(guard::KEY_HEADER).map(String::as_str)) {
        let count = gate.refusals.note_key();
        eprintln!("laterdog pool: refused {} {} without the home's key (from {}, {count} so far)", request.method, request.path, stream.peer_addr().map_or("unknown".into(), |peer| peer.to_string()));
        return respond(&mut stream, 401, &refusal("unauthorized", "Only the home's link may call the pool agent."));
    }
    let upgrade = request.headers.get("upgrade").is_some_and(|value| value.eq_ignore_ascii_case("websocket"));
    if let (Some(chat), true) = (chat_path(&request.path, "/stream"), upgrade) {
        return stream_engine(shared, stream, chat.to_string(), &request);
    }
    let (status, body) = match (request.method.as_str(), request.path.as_str()) {
        ("GET", "/status") => {
            let mut status = shared.lock().unwrap().status();
            status["guard"] = gate.view();
            (200, status)
        }
        ("POST", "/engines") => open(&shared, &request),
        ("DELETE", path) => match chat_path(path, "") {
            Some(chat) if engines::close(&shared, chat) => (200, json!({ "closed": chat })),
            _ => (404, refusal("not_warm", "No warm engine for that chat.")),
        },
        _ => (404, refusal("not_found", "No such route.")),
    };
    respond(&mut stream, status, &body);
}

fn text(socket: &mut WebSocket<TcpStream>, value: Value) -> bool {
    socket.send(Message::Text(value.to_string())).is_ok()
}

fn binary(socket: &mut WebSocket<TcpStream>, channel: u8, bytes: &[u8]) -> bool {
    let mut frame = Vec::with_capacity(bytes.len() + 1);
    frame.push(channel);
    frame.extend_from_slice(bytes);
    socket.send(Message::Binary(frame)).is_ok()
}

fn stream_engine(shared: Shared, mut stream: TcpStream, chat: String, request: &Request) {
    let Some(key) = request.headers.get("sec-websocket-key") else {
        return respond(&mut stream, 400, &refusal("invalid_upgrade", "A WebSocket key is required."));
    };
    let from = resume_from(&request.query);
    let numbered = from.is_some();
    let Some(attached) = engines::attach(&shared, &chat, from) else {
        return respond(&mut stream, 404, &refusal("not_warm", "No warm engine for that chat; open it first."));
    };
    let accept = derive_accept_key(key.as_bytes());
    if write!(stream, "HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-accept: {accept}\r\n\r\n").is_err() {
        return engines::detach(&shared, &chat, attached.id);
    }
    let _ = stream.set_read_timeout(Some(Duration::from_millis(10)));
    let _ = stream.set_nodelay(true);
    let mut socket = WebSocket::from_raw_socket(stream, Role::Server, None);
    let buffered: usize = attached.replay.iter().map(|frame| frame.2.len()).sum();
    let hello = if numbered {
        json!({ "channel": "attached", "chat": chat, "buffered": buffered, "numbered": true, "engine": attached.engine, "input": attached.input, "missed": attached.missed })
    } else {
        json!({ "channel": "attached", "chat": chat, "buffered": buffered })
    };
    let out = |socket: &mut WebSocket<TcpStream>, seq: u64, channel: u8, bytes: &[u8]| if numbered { socket.send(Message::Binary(numbered_frame(channel, seq, bytes))).is_ok() } else { binary(socket, channel, bytes) };
    let mut alive = text(&mut socket, hello);
    for (seq, channel, bytes) in &attached.replay {
        if !alive {
            break;
        }
        alive = out(&mut socket, *seq, *channel, bytes);
    }
    let cut_at = cut_after(attached.cut_ms, attached.id);
    let mut pinged = Instant::now();
    while alive {
        let mut sent = false;
        loop {
            match attached.frames.try_recv() {
                Ok(Frame::Out(seq, channel, bytes)) => {
                    alive = out(&mut socket, seq, channel, &bytes);
                    sent = true;
                }
                Ok(Frame::Exit(code)) => {
                    let _ = text(&mut socket, json!({ "channel": "exit", "code": code }));
                    alive = false;
                }
                Ok(Frame::Closed(reason)) => {
                    let _ = text(&mut socket, json!({ "channel": "closed", "reason": reason }));
                    alive = false;
                }
                Err(TryRecvError::Empty) => break,
                Err(TryRecvError::Disconnected) => alive = false,
            }
            if !alive {
                break;
            }
        }
        if !alive {
            break;
        }
        if sent && cut_at.is_some_and(|at| Instant::now() >= at) {
            engines::note_cut(&shared);
            engines::detach(&shared, &chat, attached.id);
            eprintln!("laterdog pool: cut the stream of {chat} on purpose");
            return cut(socket);
        }
        if pinged.elapsed() >= PING_EVERY {
            alive = socket.send(Message::Ping(Vec::new())).is_ok();
            pinged = Instant::now();
        }
        match socket.read() {
            Ok(Message::Binary(bytes)) => {
                let (seq, body) = if numbered {
                    match numbered_input(&bytes) {
                        Some((seq, body)) => (Some(seq), body),
                        None => {
                            let _ = text(&mut socket, json!({ "channel": "error", "message": "An input frame had no number." }));
                            continue;
                        }
                    }
                } else {
                    (None, &bytes[..])
                };
                match engines::write_input(&attached.stdin, seq, body) {
                    Wrote::Written(through) | Wrote::Duplicate(through) => {
                        engines::rest(&shared, &chat, attached.id, false);
                        if numbered {
                            alive = text(&mut socket, json!({ "channel": "ack", "input": through }));
                        }
                    }
                    Wrote::Gap(through) => {
                        let _ = text(&mut socket, json!({ "channel": "error", "message": format!("Input arrived out of order after frame {through}; attach again to resend.") }));
                        alive = false;
                    }
                    Wrote::Failed => {
                        let _ = text(&mut socket, json!({ "channel": "error", "message": "The engine stopped reading its input." }));
                    }
                }
            }
            Ok(Message::Text(frame)) => {
                let value = serde_json::from_str::<Value>(&frame).ok();
                match value.as_ref().and_then(|value| value.get("channel")).and_then(Value::as_str) {
                    Some("detach") => alive = false,
                    Some("rest") => engines::rest(&shared, &chat, attached.id, true),
                    Some("wake") => engines::rest(&shared, &chat, attached.id, false),
                    Some("ack") => {
                        if let Some(through) = value.as_ref().and_then(|value| value.get("output")).and_then(Value::as_u64) {
                            engines::confirm(&shared, &chat, attached.id, through);
                        }
                    }
                    _ => {}
                }
            }
            Ok(Message::Close(_)) => alive = false,
            Ok(_) => {}
            Err(WsError::Io(error)) if matches!(error.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => {}
            Err(_) => alive = false,
        }
    }
    let _ = socket.close(None);
    let _ = socket.flush();
    engines::detach(&shared, &chat, attached.id);
}

pub fn listen(shared: Shared, key: Key, hidden: Vec<String>, networks: bool, port: u16) {
    let listener = guard::listen(port).unwrap_or_else(|error| {
        eprintln!("laterdog pool: could not listen on {port}: {error}");
        std::process::exit(1)
    });
    eprintln!("laterdog pool: listening on {port}; only the home's link with this host's key is served");
    let gate = Arc::new(Gate { key, refusals: Refusals::default(), hidden, networks });
    accept(listener, shared, gate);
}

fn accept(listener: TcpListener, shared: Shared, gate: Arc<Gate>) {
    for mut stream in listener.incoming().flatten() {
        let peer = stream.peer_addr().map(|peer| peer.ip());
        if peer.as_ref().map_or(true, |peer| guard::from_inside(*peer, &guard::local_addresses())) {
            let count = gate.refusals.note_inside();
            eprintln!("laterdog pool: refused a connection from inside this machine ({}, {count} so far)", peer.map_or("unknown".into(), |peer| peer.to_string()));
            let _ = stream.write_all(b"HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\nconnection: close\r\n\r\n");
            continue;
        }
        let shared = shared.clone();
        let gate = gate.clone();
        thread::spawn(move || serve_one(shared, &gate, stream));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    use crate::engines::{Config, Pool};
    use crate::policy::Limits;
    use std::path::PathBuf;
    use std::sync::Mutex;
    use tungstenite::client::IntoClientRequest;

    const SCRIPT: &str = "while read word; do i=0; while [ $i -lt 300 ]; do echo \"$word $i\"; i=$((i+1)); [ $((i % 30)) -eq 0 ] && sleep 0.02; done; done";

    fn key() -> String {
        "5e".repeat(32)
    }

    fn gate() -> Arc<Gate> {
        Arc::new(Gate { key: Key::new(&key()).unwrap(), refusals: Refusals::default(), hidden: Vec::new(), networks: false })
    }

    static AGENTS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

    fn agent() -> (Shared, u16, PathBuf) {
        let root = std::env::temp_dir().join(format!("laterdog-pool-stream-{}-{}", std::process::id(), AGENTS.fetch_add(1, Ordering::Relaxed)));
        let config = Config {
            root: root.clone(),
            engine_root: "/bin/".into(),
            shell_dir: root.join("shell"),
            limits: Limits { budget_percent: 75, idle_ms: 600_000, estimate_floor: 0 },
            scratch_bytes: 64 * 1024 * 1024,
            disk_floor_bytes: 0,
            command_seconds: 60,
            command_bytes: 64 * 1024 * 1024,
            max_engines: 4,
            buffer_bytes: 1024 * 1024,
            cut_ms: 0,
            keep_chat_bytes: 0,
            keep_total_bytes: 0,
        };
        let shared = Arc::new(Mutex::new(Pool::new(config)));
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let serving = shared.clone();
        let gate = gate();
        thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let shared = serving.clone();
                let gate = gate.clone();
                thread::spawn(move || serve_one(shared, &gate, stream));
            }
        });
        engines::open(&shared, "c1", &["/bin/sh".into(), "-c".into(), SCRIPT.into()], &[]).ok().expect("the engine starts");
        (shared, port, root)
    }

    fn attach(port: u16, from: Option<u64>) -> (WebSocket<TcpStream>, Value) {
        let stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
        stream.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
        let query = from.map(|from| format!("?from={from}")).unwrap_or_default();
        let mut request = format!("ws://127.0.0.1:{port}/engines/c1/stream{query}").into_client_request().unwrap();
        request.headers_mut().insert(guard::KEY_HEADER, key().parse().unwrap());
        let (mut socket, _) = tungstenite::client::client(request, stream).unwrap();
        let Message::Text(hello) = socket.read().unwrap() else { panic!("no hello") };
        (socket, serde_json::from_str(&hello).unwrap())
    }

    fn call(port: u16, head: &str) -> String {
        call_at(std::net::IpAddr::V4(std::net::Ipv4Addr::LOCALHOST), port, head)
    }

    fn input(socket: &mut WebSocket<TcpStream>, seq: u64, text: &str) {
        let mut frame = seq.to_be_bytes().to_vec();
        frame.extend_from_slice(text.as_bytes());
        socket.send(Message::Binary(frame)).unwrap();
    }

    struct Reader {
        last: u64,
        out: Vec<u8>,
        duplicates: u64,
    }

    impl Reader {
        fn take(&mut self, socket: &mut WebSocket<TcpStream>, until: impl Fn(&Reader) -> bool) -> Vec<Value> {
            let mut texts = Vec::new();
            while !until(self) {
                match socket.read().expect("the stream keeps going") {
                    Message::Binary(frame) => {
                        let seq = u64::from_be_bytes(frame[1..9].try_into().unwrap());
                        if seq <= self.last {
                            self.duplicates += 1;
                            continue;
                        }
                        assert_eq!(seq, self.last + 1, "frames arrive in order with no gap");
                        self.last = seq;
                        if frame[0] == 1 {
                            self.out.extend_from_slice(&frame[9..]);
                        }
                    }
                    Message::Text(text) => texts.push(serde_json::from_str(&text).unwrap()),
                    _ => {}
                }
            }
            texts
        }

        fn lines(&self) -> Vec<String> {
            String::from_utf8_lossy(&self.out).lines().map(str::to_string).collect()
        }
    }

    fn expected(word: &str) -> Vec<String> {
        (0..300).map(|i| format!("{word} {i}")).collect()
    }

    fn drop_hard(socket: WebSocket<TcpStream>) {
        let linger = libc::linger { l_onoff: 1, l_linger: 0 };
        unsafe {
            libc::setsockopt(socket.get_ref().as_raw_fd(), libc::SOL_SOCKET, libc::SO_LINGER, &linger as *const libc::linger as *const libc::c_void, std::mem::size_of::<libc::linger>() as libc::socklen_t);
        }
        drop(socket);
    }

    fn resting(shared: &Shared, want: bool) -> bool {
        for _ in 0..100 {
            let status = shared.lock().unwrap().status();
            let engine = status["engines"].as_array().unwrap().iter().find(|engine| engine["chat"] == "c1").cloned();
            if engine.as_ref().map(|engine| engine["resting"] == want).unwrap_or(false) {
                return true;
            }
            thread::sleep(Duration::from_millis(20));
        }
        false
    }

    #[test]
    fn an_engine_rests_while_the_home_holds_it_and_wakes_on_input_a_wake_or_a_detach() {
        let (shared, port, root) = agent();
        let (mut socket, _) = attach(port, Some(0));
        assert!(resting(&shared, false));
        socket.send(Message::Text(json!({ "channel": "rest" }).to_string())).unwrap();
        assert!(resting(&shared, true));
        input(&mut socket, 1, "gamma\n");
        assert!(resting(&shared, false));
        let mut reader = Reader { last: 0, out: Vec::new(), duplicates: 0 };
        reader.take(&mut socket, |reader| reader.lines().len() >= 300);
        socket.send(Message::Text(json!({ "channel": "rest" }).to_string())).unwrap();
        assert!(resting(&shared, true));
        socket.send(Message::Text(json!({ "channel": "wake" }).to_string())).unwrap();
        assert!(resting(&shared, false));
        socket.send(Message::Text(json!({ "channel": "rest" }).to_string())).unwrap();
        assert!(resting(&shared, true));
        drop_hard(socket);
        assert!(resting(&shared, false));
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn a_dropped_stream_resumes_from_the_last_frame_the_home_read_with_nothing_lost_doubled_or_reordered() {
        let (shared, port, root) = agent();
        let (mut socket, hello) = attach(port, Some(0));
        assert_eq!(hello["numbered"], true);
        assert_eq!(hello["input"], 0);
        let engine = hello["engine"].clone();
        input(&mut socket, 1, "alpha\n");
        let mut reader = Reader { last: 0, out: Vec::new(), duplicates: 0 };
        reader.take(&mut socket, |reader| reader.lines().len() >= 20);
        drop_hard(socket);
        thread::sleep(Duration::from_millis(300));

        let (mut socket, hello) = attach(port, Some(reader.last));
        assert_eq!(hello["engine"], engine);
        assert_eq!(hello["input"], 1);
        assert_eq!(hello["missed"], 0);
        reader.take(&mut socket, |reader| reader.lines().len() >= 300);
        assert_eq!(reader.lines(), expected("alpha"));

        input(&mut socket, 1, "alpha\n");
        let mut acks = Vec::new();
        while acks.is_empty() {
            if let Message::Text(text) = socket.read().unwrap() {
                acks.push(serde_json::from_str::<Value>(&text).unwrap());
            }
        }
        assert_eq!(acks[0], json!({ "channel": "ack", "input": 1 }));
        input(&mut socket, 3, "gamma\n");
        let mut closed = false;
        let mut error = Value::Null;
        while !closed {
            match socket.read() {
                Ok(Message::Text(text)) => error = serde_json::from_str(&text).unwrap(),
                Ok(Message::Close(_)) | Err(_) => closed = true,
                Ok(_) => {}
            }
        }
        assert_eq!(error["channel"], "error");

        let (mut socket, hello) = attach(port, Some(reader.last));
        assert_eq!(hello["input"], 1);
        input(&mut socket, 2, "beta\n");
        reader.take(&mut socket, |reader| reader.lines().len() >= 600);
        assert_eq!(reader.lines(), [expected("alpha"), expected("beta")].concat());
        assert_eq!(reader.duplicates, 0);
        let status = shared.lock().unwrap().status();
        assert_eq!(status["streams"]["missedFrames"], 0);
        assert!(status["streams"]["replayedFrames"].as_u64().unwrap() > 0);
        engines::close(&shared, "c1");
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn a_home_that_sends_no_resume_number_gets_plain_frames_as_before() {
        let (shared, port, root) = agent();
        let (mut socket, hello) = attach(port, None);
        assert!(hello.get("numbered").is_none());
        socket.send(Message::Binary(b"plain\n".to_vec())).unwrap();
        let mut out = Vec::new();
        while !String::from_utf8_lossy(&out).contains("plain 299\n") {
            if let Message::Binary(frame) = socket.read().unwrap() {
                assert_eq!(frame[0], 1, "{}", String::from_utf8_lossy(&frame[1..]));
                out.extend_from_slice(&frame[1..]);
            }
        }
        assert_eq!(String::from_utf8_lossy(&out).lines().map(str::to_string).collect::<Vec<_>>(), expected("plain"));
        engines::close(&shared, "c1");
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn answers_only_calls_that_carry_the_homes_key() {
        let (shared, port, root) = agent();
        let wrong = "77".repeat(32);
        for head in [
            "GET /status HTTP/1.1\r\nhost: pool\r\n\r\n".to_string(),
            format!("GET /status HTTP/1.1\r\n{}: {wrong}\r\n\r\n", guard::KEY_HEADER),
            format!("DELETE /engines/c1 HTTP/1.1\r\n{}: {}\r\n\r\n", guard::KEY_HEADER, &key()[..63]),
            "POST /engines HTTP/1.1\r\ncontent-length: 2\r\n\r\n{}".to_string(),
            "GET /engines/c1/stream HTTP/1.1\r\nupgrade: websocket\r\nsec-websocket-key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n".to_string(),
        ] {
            let answer = call(port, &head);
            assert!(answer.starts_with("HTTP/1.1 401"), "{head:?} -> {answer}");
            assert!(!answer.contains("c1"), "{answer}");
        }
        assert_eq!(shared.lock().unwrap().status()["engines"].as_array().unwrap().len(), 1, "the engine is untouched");
        let answer = call(port, &format!("GET /status HTTP/1.1\r\n{}: {}\r\n\r\n", guard::KEY_HEADER, key()));
        assert!(answer.starts_with("HTTP/1.1 200"), "{answer}");
        let body: Value = serde_json::from_str(answer.split("\r\n\r\n").nth(1).unwrap()).unwrap();
        assert_eq!(body["engines"][0]["chat"], "c1");
        assert_eq!(body["guard"]["keyed"], true);
        assert_eq!(body["guard"]["refusedKey"], 5);
        engines::close(&shared, "c1");
        let _ = std::fs::remove_dir_all(root);
    }

    fn guarded() -> (u16, Arc<Gate>, PathBuf) {
        let root = std::env::temp_dir().join(format!("laterdog-pool-inside-{}-{}", std::process::id(), AGENTS.fetch_add(1, Ordering::Relaxed)));
        let config = Config {
            root: root.clone(),
            engine_root: "/bin/".into(),
            shell_dir: root.join("shell"),
            limits: Limits { budget_percent: 75, idle_ms: 600_000, estimate_floor: 0 },
            scratch_bytes: 1024 * 1024,
            disk_floor_bytes: 0,
            command_seconds: 60,
            command_bytes: 1024 * 1024,
            max_engines: 1,
            buffer_bytes: 1024,
            cut_ms: 0,
            keep_chat_bytes: 0,
            keep_total_bytes: 0,
        };
        let shared = Arc::new(Mutex::new(Pool::new(config)));
        let listener = guard::listen(0).unwrap();
        let port = listener.local_addr().unwrap().port();
        let gate = gate();
        let watching = gate.clone();
        thread::spawn(move || accept(listener, shared, gate));
        (port, watching, root)
    }

    fn call_at(address: std::net::IpAddr, port: u16, head: &str) -> String {
        let mut stream = TcpStream::connect((address, port)).unwrap();
        stream.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
        stream.write_all(head.as_bytes()).unwrap();
        let mut answer = String::new();
        let _ = stream.read_to_string(&mut answer);
        answer
    }

    #[test]
    fn refuses_every_connection_from_inside_this_machine_even_with_the_key() {
        let (port, gate, root) = guarded();
        let mut addresses: Vec<std::net::IpAddr> = guard::local_addresses().into_iter().filter(|address| address.is_ipv4()).collect();
        addresses.sort();
        assert!(addresses.len() >= 2, "loopback and at least one outside address: {addresses:?}");
        for address in &addresses {
            let answer = call_at(*address, port, &format!("GET /status HTTP/1.1\r\n{}: {}\r\n\r\n", guard::KEY_HEADER, key()));
            assert!(answer.starts_with("HTTP/1.1 403"), "{address}: {answer}");
            assert!(!answer.contains("engines"));
        }
        assert_eq!(gate.refusals.inside.load(Ordering::Relaxed), addresses.len() as u64);
        let _ = std::fs::remove_dir_all(root);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn a_chat_user_cannot_read_the_agent_through_any_address_of_its_machine() {
        if unsafe { libc::geteuid() } != 0 {
            eprintln!("acting as a chat user needs root; run with sudo");
            return;
        }
        let (port, gate, root) = guarded();
        let addresses: Vec<std::net::IpAddr> = guard::local_addresses().into_iter().filter(|address| address.is_ipv4()).collect();
        for address in &addresses {
            let pid = unsafe { libc::fork() };
            if pid == 0 {
                let dropped = unsafe { libc::setgroups(0, std::ptr::null()) == 0 && libc::setgid(engines::FIRST_UID + 1) == 0 && libc::setuid(engines::FIRST_UID + 1) == 0 };
                let answer = if dropped { call_at(*address, port, &format!("GET /status HTTP/1.1\r\n{}: {}\r\n\r\n", guard::KEY_HEADER, key())) } else { String::new() };
                unsafe { libc::_exit(if !dropped { 3 } else if answer.starts_with("HTTP/1.1 403") && !answer.contains("engines") { 0 } else { 1 }) };
            }
            let mut status = 0;
            unsafe { libc::waitpid(pid, &mut status, 0) };
            assert_eq!(libc::WEXITSTATUS(status), 0, "uid {} through {address}", engines::FIRST_UID + 1);
        }
        assert_eq!(gate.refusals.inside.load(Ordering::Relaxed), addresses.len() as u64);
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn reads_the_resume_number_only_when_it_is_a_plain_number() {
        let (path, query) = split_target("/engines/c1/stream?from=42&x=1");
        assert_eq!(path, "/engines/c1/stream");
        assert_eq!(resume_from(&query), Some(42));
        assert_eq!(resume_from(&split_target("/engines/c1/stream?from=0").1), Some(0));
        for bad in ["/s", "/s?from=", "/s?from=-1", "/s?from=1e3", "/s?from=123456789012345678901"] {
            assert_eq!(resume_from(&split_target(bad).1), None, "{bad}");
        }
    }

    #[test]
    fn cuts_streams_only_when_asked_to() {
        assert!(cut_after(0, 1).is_none());
        let at = cut_after(10_000, 7).unwrap();
        let wait = at.saturating_duration_since(Instant::now());
        assert!(wait >= Duration::from_millis(4_900) && wait <= Duration::from_millis(15_000), "{wait:?}");
    }

    #[test]
    fn routes_only_well_formed_chat_paths() {
        assert_eq!(chat_path("/engines/dog_1.t2/stream", "/stream"), Some("dog_1.t2"));
        assert_eq!(chat_path("/engines/a/b/stream", "/stream"), None);
        assert_eq!(chat_path("/engines/dog_1", ""), Some("dog_1"));
        assert_eq!(chat_path("/status", ""), None);
    }

    #[test]
    fn reads_engine_env_as_string_pairs_only() {
        assert_eq!(pairs(Some(&json!({ "A": "1" }))), Some(vec![("A".into(), "1".into())]));
        assert_eq!(pairs(None), Some(vec![]));
        assert_eq!(pairs(Some(&json!({ "A": 1 }))), None);
    }
}
