use crate::json::{self, Obj};
use crate::shared::*;

pub fn only_the_folder_itself(before: &Obj, kept: &Obj) -> bool {
    kind_is(Some(before), "dir") && kind_is(Some(kept), "dir") && json::strict_eq(&field(before, "mode"), &field(kept, "mode"))
}

pub fn replaced_the_folder(before: Option<&Obj>, folder: Option<&Obj>, other: Option<&Obj>) -> bool {
    match (before, folder, other) {
        (Some(before), Some(folder), Some(other)) => !kind_is(Some(other), "dir") && only_the_folder_itself(before, folder),
        _ => false,
    }
}

pub fn unlinked(entry: &Obj) -> Obj {
    let plain = json::spread(entry);
    plain.borrow_mut().remove("hardlink");
    plain
}

fn within(path: &str, root: &str) -> bool {
    path.strip_prefix(root).is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
}

fn lacks_folder(entries: &OMap<Obj>, path: &str) -> bool {
    path.rfind('/').is_some_and(|slash| !kind_is(entries.get(&path[..slash]), "dir"))
}

fn outermost_deleted(path: &str, deleter: &Tree) -> String {
    for (slash, _) in path.match_indices('/') {
        if !deleter.entries.has(&path[..slash]) {
            return path[..slash].to_string();
        }
    }
    path.to_string()
}

pub fn bring_back_deleted(entries: &mut OMap<Obj>, local: &Tree, remote: &Tree, changed_after_delete: Vec<String>) -> Vec<String> {
    let mut wanted = changed_after_delete;
    let orphans: Vec<String> = entries.keys().filter(|path| lacks_folder(entries, path)).cloned().collect();
    wanted.extend(orphans);
    let mut brought: Vec<String> = Vec::new();
    let mut returned: Vec<String> = Vec::new();
    for path in wanted {
        if brought.iter().any(|root| within(&path, root)) {
            continue;
        }
        let (holder, deleter) = if local.entries.has(&path) { (local, remote) } else { (remote, local) };
        if !holder.entries.has(&path) || deleter.entries.has(&path) {
            continue;
        }
        let root = outermost_deleted(&path, deleter);
        for (under, entry) in holder.entries.iter() {
            if !within(under, &root) {
                continue;
            }
            entries.set(under, entry.clone());
            returned.push(under.to_string());
        }
        brought.push(root);
    }
    returned
}
