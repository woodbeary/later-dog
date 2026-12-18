use crate::json::{self, Json};
use crate::store::Net;
use crate::util::*;
use std::collections::HashMap;

pub const BATCH_OBJECTS: usize = 64;
pub const BATCH_BYTES: u64 = 3 * 1024 * 1024;
pub const SMALL_FILE_BYTES: u64 = 256 * 1024;

const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

pub fn encode64(out: &mut String, bytes: &[u8]) {
    for group in bytes.chunks(3) {
        let n = (group[0] as u32) << 16 | (*group.get(1).unwrap_or(&0) as u32) << 8 | *group.get(2).unwrap_or(&0) as u32;
        out.push(ALPHABET[(n >> 18) as usize & 63] as char);
        out.push(ALPHABET[(n >> 12) as usize & 63] as char);
        out.push(if group.len() > 1 { ALPHABET[(n >> 6) as usize & 63] as char } else { '=' });
        out.push(if group.len() > 2 { ALPHABET[n as usize & 63] as char } else { '=' });
    }
}

pub fn decode64(text: &str) -> Option<Vec<u8>> {
    let value = |c: u8| -> Option<u32> {
        match c {
            b'A'..=b'Z' => Some((c - b'A') as u32),
            b'a'..=b'z' => Some((c - b'a' + 26) as u32),
            b'0'..=b'9' => Some((c - b'0' + 52) as u32),
            b'+' => Some(62),
            b'/' => Some(63),
            _ => None,
        }
    };
    let digits = text.trim_end_matches('=').as_bytes();
    if digits.len() % 4 == 1 || text.len() - digits.len() > 2 {
        return None;
    }
    let mut bytes = Vec::with_capacity(digits.len() / 4 * 3 + 2);
    for group in digits.chunks(4) {
        let mut n: u32 = 0;
        for c in group {
            n = n << 6 | value(*c)?;
        }
        n <<= 6 * (4 - group.len() as u32);
        bytes.push((n >> 16) as u8);
        if group.len() > 2 {
            bytes.push((n >> 8) as u8);
        }
        if group.len() > 3 {
            bytes.push(n as u8);
        }
    }
    Some(bytes)
}

pub fn groups(sizes: &[u64], most: usize) -> Vec<Vec<usize>> {
    let mut out: Vec<Vec<usize>> = Vec::new();
    let mut open: Vec<usize> = Vec::new();
    let mut held: u64 = 0;
    for (index, size) in sizes.iter().enumerate() {
        if *size > SMALL_FILE_BYTES {
            out.push(vec![index]);
            continue;
        }
        if !open.is_empty() && (open.len() >= most || held + size > BATCH_BYTES) {
            out.push(std::mem::take(&mut open));
            held = 0;
        }
        open.push(index);
        held += size;
    }
    if !open.is_empty() {
        out.push(open);
    }
    out
}

pub struct Sent<'a> {
    pub kind: &'static str,
    pub sha: &'a str,
    pub bytes: &'a [u8],
}

fn asked(net: &Net, body: &str) -> Option<Json> {
    if net.batch_off() {
        return None;
    }
    let reply = net.request("/batch", "POST", Some((body.as_bytes(), "application/json"))).ok()?;
    if !reply.ok() {
        if matches!(reply.status, 400 | 403 | 404 | 405) {
            net.set_batch_off();
        }
        return None;
    }
    json::parse(&String::from_utf8_lossy(&reply.body)).ok()
}

pub fn put_batch(net: &Net, objects: &[Sent]) -> bool {
    if objects.is_empty() {
        return true;
    }
    if objects.len() > BATCH_OBJECTS {
        return false;
    }
    let mut body = String::from("{\"op\":\"put\",\"objects\":[");
    for (index, object) in objects.iter().enumerate() {
        if index > 0 {
            body.push(',');
        }
        body.push_str("{\"kind\":");
        json::quote(&mut body, object.kind);
        body.push_str(",\"sha256\":");
        json::quote(&mut body, object.sha);
        body.push_str(",\"base64\":\"");
        encode64(&mut body, object.bytes);
        body.push_str("\"}");
    }
    body.push_str("]}");
    asked(net, &body).is_some()
}

pub fn get_batch(net: &Net, kind: &str, hashes: &[String]) -> HashMap<String, Vec<u8>> {
    let mut found: HashMap<String, Vec<u8>> = HashMap::new();
    if hashes.is_empty() || hashes.len() > BATCH_OBJECTS {
        return found;
    }
    let mut body = String::from("{\"op\":\"get\",\"objects\":[");
    for (index, hash) in hashes.iter().enumerate() {
        if index > 0 {
            body.push(',');
        }
        body.push_str("{\"kind\":");
        json::quote(&mut body, kind);
        body.push_str(",\"sha256\":");
        json::quote(&mut body, hash);
        body.push('}');
    }
    body.push_str("]}");
    let answer = match asked(net, &body) {
        Some(answer) => answer,
        None => return found,
    };
    let objects = answer.as_obj().and_then(|o| o.borrow().get("objects")).and_then(|v| v.as_arr().cloned());
    for object in objects.iter().flat_map(|list| list.iter()) {
        let o = match object.as_obj() {
            Some(o) => o.borrow(),
            None => continue,
        };
        let sha = match o.get("sha256") {
            Some(Json::Str(s)) => s,
            _ => continue,
        };
        let bytes = match o.get("base64") {
            Some(Json::Str(text)) => decode64(&text),
            _ => None,
        };
        if let Some(bytes) = bytes {
            if hashes.contains(&sha) && sha256_hex(&bytes) == sha {
                found.insert(sha, bytes);
            }
        }
    }
    found
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_round_trips_every_length_and_refuses_what_is_not_base64() {
        let mut bytes: Vec<u8> = Vec::new();
        for n in 0..=255u8 {
            let mut text = String::new();
            encode64(&mut text, &bytes);
            assert_eq!(text.len() % 4, 0);
            assert_eq!(decode64(&text).as_deref(), Some(bytes.as_slice()));
            bytes.push(n.wrapping_mul(37));
        }
        let mut hello = String::new();
        encode64(&mut hello, b"hello");
        assert_eq!(hello, "aGVsbG8=");
        assert_eq!(decode64("aGVsbG8"), Some(b"hello".to_vec()));
        assert_eq!(decode64("a"), None);
        assert_eq!(decode64("aGV$bG8="), None);
        assert_eq!(decode64("aGVsbG8==="), None);
    }

    #[test]
    fn small_files_share_a_request_and_a_large_file_goes_alone() {
        let k = 1024u64;
        assert_eq!(groups(&[k, k, SMALL_FILE_BYTES + 1, k], 32), vec![vec![2], vec![0, 1, 3]]);
        assert_eq!(groups(&[k, k, k], 2), vec![vec![0, 1], vec![2]]);
        let big = SMALL_FILE_BYTES;
        let sizes = vec![big; 13];
        let made = groups(&sizes, 32);
        assert_eq!(made.iter().map(|g| g.len()).collect::<Vec<_>>(), vec![12, 1]);
        assert!(made.iter().all(|g| g.iter().map(|i| sizes[*i]).sum::<u64>() <= BATCH_BYTES));
        assert_eq!(groups(&[], 32), Vec::<Vec<usize>>::new());
        assert_eq!(groups(&[0, 0], 32), vec![vec![0, 1]]);
    }
}
