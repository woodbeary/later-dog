use crate::json::{self, Json, Obj};
use crate::util::{fail, R};
use std::collections::HashMap;

pub const BLOB_BYTES: usize = 8 * 1024 * 1024;
pub const PAGE_SIZE: usize = 64;

#[derive(Clone, Default)]
pub struct OMap<V: Clone> {
    order: Vec<Option<String>>,
    map: HashMap<String, (usize, V)>,
}

impl<V: Clone> OMap<V> {
    pub fn new() -> Self {
        OMap { order: Vec::new(), map: HashMap::new() }
    }
    pub fn get(&self, k: &str) -> Option<&V> {
        self.map.get(k).map(|(_, v)| v)
    }
    pub fn has(&self, k: &str) -> bool {
        self.map.contains_key(k)
    }
    pub fn set(&mut self, k: &str, v: V) {
        if let Some(slot) = self.map.get_mut(k) {
            slot.1 = v;
        } else {
            self.order.push(Some(k.to_string()));
            self.map.insert(k.to_string(), (self.order.len() - 1, v));
        }
    }
    pub fn delete(&mut self, k: &str) {
        if let Some((i, _)) = self.map.remove(k) {
            self.order[i] = None;
        }
    }
    pub fn len(&self) -> usize {
        self.map.len()
    }
    pub fn keys(&self) -> impl Iterator<Item = &String> {
        self.order.iter().flatten()
    }
    pub fn iter(&self) -> impl Iterator<Item = (&String, &V)> {
        self.order.iter().flatten().map(move |k| (k, &self.map[k].1))
    }
    pub fn values(&self) -> impl Iterator<Item = &V> {
        self.order.iter().flatten().map(move |k| &self.map[k].1)
    }
}

#[derive(Clone)]
pub struct Tree {
    pub mode: f64,
    pub mtime: Option<f64>,
    pub entries: OMap<Obj>,
}

pub fn field(e: &Obj, k: &str) -> Option<Json> {
    e.borrow().get(k)
}

pub fn text(e: &Obj, k: &str) -> Option<String> {
    match e.borrow().get(k) {
        Some(Json::Str(s)) => Some(s),
        _ => None,
    }
}

pub fn kind_is(e: Option<&Obj>, kind: &str) -> bool {
    e.is_some_and(|e| text(e, "kind").as_deref() == Some(kind))
}

pub fn path_of(e: &Obj) -> String {
    text(e, "path").unwrap_or_default()
}

pub fn num(e: &Obj, k: &str) -> f64 {
    e.borrow().get(k).map(|v| v.to_number()).unwrap_or(f64::NAN)
}

pub fn truthy(e: &Obj, k: &str) -> bool {
    e.borrow().get(k).is_some_and(|v| v.truthy())
}

pub fn set(e: &Obj, k: &str, v: Json) {
    e.borrow_mut().set(k, v);
}

pub fn compare_paths(a: &str, b: &str) -> std::cmp::Ordering {
    a.as_bytes().cmp(b.as_bytes())
}

pub fn safe_path_value(path: &Option<Json>) -> bool {
    match path {
        Some(Json::Str(p)) => safe_path(p),
        _ => false,
    }
}

pub fn safe_path(path: &str) -> bool {
    !path.is_empty() && !path.contains('\0') && path.split('/').all(|part| !part.is_empty() && part != "." && part != "..")
}

pub fn safe_link(path: &str, target: &Option<Json>) -> bool {
    let target = match target {
        Some(Json::Str(t)) => t,
        _ => return false,
    };
    if target.is_empty() || target.starts_with('/') || target.contains('\0') {
        return false;
    }
    let mut depth: i64 = path.split('/').count() as i64 - 1;
    for part in target.split('/') {
        if part == ".." {
            depth -= 1;
            if depth < 0 {
                return false;
            }
        } else if !part.is_empty() && part != "." {
            depth += 1;
        }
    }
    true
}

pub fn materialized_link(e: &Obj) -> R<String> {
    let path = field(e, "path");
    let target = field(e, "target");
    let bad_target = match &target {
        Some(Json::Str(t)) => t.is_empty() || t.contains('\0'),
        Some(v) => !v.truthy(),
        None => true,
    };
    if !safe_path_value(&path) || bad_target {
        return fail("Invalid working folder link");
    }
    let path = match path {
        Some(Json::Str(p)) => p,
        _ => unreachable!(),
    };
    let scoped = field(e, "scopedTarget");
    if matches!(scoped, Some(Json::Null)) {
        return Ok(path[path.rfind('/').map(|i| i + 1).unwrap_or(0)..].to_string());
    }
    let chosen = match scoped {
        Some(v) => Some(v),
        None => target,
    };
    if !safe_link(&path, &chosen) {
        return fail("Working folder link escapes its scope");
    }
    Ok(chosen.and_then(|v| v.as_str().map(|s| s.to_string())).unwrap_or_default())
}

pub fn same_time(a: &Option<Json>, b: &Option<Json>) -> bool {
    match (a, b) {
        (Some(x), Some(y)) => (x.to_number() - y.to_number()).abs() < 0.002,
        _ => true,
    }
}

pub fn same_time_num(a: Option<f64>, b: Option<f64>) -> bool {
    match (a, b) {
        (Some(x), Some(y)) => (x - y).abs() < 0.002,
        _ => true,
    }
}

pub fn same_entry(a: Option<&Obj>, b: Option<&Obj>) -> bool {
    let (a, b) = match (a, b) {
        (Some(a), Some(b)) => (a, b),
        (None, None) => return true,
        _ => return false,
    };
    if !same_time(&field(a, "mtimeMs"), &field(b, "mtimeMs")) {
        return false;
    }
    let ka = text(a, "kind");
    let kb = text(b, "kind");
    let eq = |k: &str| json::strict_eq(&field(a, k), &field(b, k));
    if ka.as_deref() == Some("dir") && kb.as_deref() == Some("dir") {
        return eq("mode");
    }
    if ka.as_deref() == Some("link") && kb.as_deref() == Some("link") {
        return (field(a, "mode").is_none() || field(b, "mode").is_none() || eq("mode")) && eq("target") && eq("scopedTarget");
    }
    ka.as_deref() == Some("file") && kb.as_deref() == Some("file") && eq("mode") && eq("size") && eq("sha256") && eq("hardlink")
}

pub fn valid_mode(v: &Option<Json>) -> bool {
    match v {
        Some(Json::Num(n)) => n.fract() == 0.0 && n.is_finite() && *n >= 0.0 && *n <= 4095.0,
        _ => false,
    }
}

pub fn valid_hash_value(v: &Option<Json>) -> bool {
    matches!(v, Some(Json::Str(s)) if crate::util::valid_hash(s))
}

pub fn entry_json(e: &Obj) -> String {
    json::stringify(&Json::Obj(e.clone()))
}
