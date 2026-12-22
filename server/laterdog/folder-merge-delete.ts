import type { WorkFolderEntry } from "../../shared/work-folder-store.ts";
import type { FolderTree } from "./engine-folder-store.ts";

export function onlyTheFolderItself(before: WorkFolderEntry, kept: WorkFolderEntry): boolean {
  return before.kind === "dir" && kept.kind === "dir" && before.mode === kept.mode;
}

export function replacedTheFolder(before?: WorkFolderEntry, folder?: WorkFolderEntry, other?: WorkFolderEntry): boolean {
  return !!before && !!folder && !!other && other.kind !== "dir" && onlyTheFolderItself(before, folder);
}

export function unlinked(entry: WorkFolderEntry): WorkFolderEntry {
  if (entry.kind !== "file") return entry;
  const { hardlink: _hardlink, ...plain } = entry;
  return plain;
}

const within = (path: string, root: string) => path === root || path.startsWith(`${root}/`);

function lacksFolder(entries: Map<string, WorkFolderEntry>, path: string): boolean {
  const slash = path.lastIndexOf("/");
  return slash >= 0 && entries.get(path.slice(0, slash))?.kind !== "dir";
}

function outermostDeleted(path: string, deleter: FolderTree): string {
  const names = path.split("/");
  for (let depth = 1; depth < names.length; depth++) {
    const above = names.slice(0, depth).join("/");
    if (!deleter.entries.has(above)) return above;
  }
  return path;
}

export function bringBackDeleted(entries: Map<string, WorkFolderEntry>, local: FolderTree, remote: FolderTree, changedAfterDelete: string[]): string[] {
  const wanted = [...changedAfterDelete];
  for (const path of entries.keys()) if (lacksFolder(entries, path)) wanted.push(path);
  const brought: string[] = [];
  const returned: string[] = [];
  for (const path of wanted) {
    if (brought.some((root) => within(path, root))) continue;
    const holder = local.entries.has(path) ? local : remote;
    const deleter = holder === local ? remote : local;
    if (!holder.entries.has(path) || deleter.entries.has(path)) continue;
    const root = outermostDeleted(path, deleter);
    brought.push(root);
    for (const [under, entry] of holder.entries) {
      if (!within(under, root)) continue;
      entries.set(under, entry);
      returned.push(under);
    }
  }
  return returned;
}
