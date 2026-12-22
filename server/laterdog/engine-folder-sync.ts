import {
  copyFileSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  rmdirSync,
  realpathSync,
  readlinkSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { writeFileAtomic } from "../atomic.ts";
import {
  materializedWorkFolderLink,
  type WorkFolderEntry,
  type WorkFolderGrant,
} from "../../shared/work-folder-store.ts";
import { FolderStore, folderHash, type FolderTree } from "./engine-folder-store.ts";
import {
  applyFolder,
  clashingFiles,
  equalTree,
  mergeFolder,
  sameFolderEntry,
  uploadChanged,
  visitFolder,
  validateFolderHardlinks,
  type FolderVisit,
} from "./engine-folder-files.ts";

export const FOLDER_GONE_EXIT = 75;

export class FolderGone extends Error {}

export function keptAsideName(key: string, now = new Date()): string {
  return `${key}.computer-${now.toISOString().replace(/[:.]/g, "-")}.preserved`;
}

function preserveUntrackedMemoryMirror(local: FolderTree, remote: FolderTree) {
  const entries = new Map(local.entries);
  const originalPaths = new Map<string, string>();
  const archive = ".laterdog-preserved-memory";
  const linked = new Set([...local.entries.values(), ...remote.entries.values()].flatMap(entry =>
    entry.kind === "file" && entry.hardlink ? [entry.path, entry.hardlink] : [],
  ));
  for (const [path, mirror] of local.entries) {
    if (path !== "MEMORY.md" && !/^memory\/.+\.md$/.test(path)) continue;
    const primary = remote.entries.get(path);
    if (mirror.kind !== "file" || primary?.kind !== "file" || linked.has(path) ||
        !(primary.mode & 0o200) || mirror.mode !== ((primary.mode & 0o444) | 0o400)) continue;
    entries.delete(path);
    const version = folderHash(JSON.stringify([path, mirror.sha256, mirror.mode, mirror.mtimeMs]));
    const preserved = archive + "/" + version + "/" + path;
    const copy = { ...mirror, path: preserved };
    const existing = entries.get(preserved) ?? remote.entries.get(preserved);
    if (existing && !sameFolderEntry(existing, copy)) throw new Error("A preserved memory file differs from the original");
    if (!existing) {
      for (let dir = dirname(preserved); dir !== "."; dir = dirname(dir)) {
        const known = entries.get(dir) ?? remote.entries.get(dir);
        if (known && known.kind !== "dir") throw new Error("A preserved memory path is not a directory");
        if (!known) entries.set(dir, { kind: "dir", path: dir, mode: 0o700 });
      }
      entries.set(preserved, copy);
      originalPaths.set(preserved, path);
    }
  }
  return { tree: { ...local, entries }, originalPaths };
}

export const ENGINE_FOLDER_STATE = "/home/dog/.laterdog-engine/work-folders";
export interface EngineWorkFolder {
  path: string;
  grant: WorkFolderGrant;
  aliases?: { name: string; target: string }[];
  linkProjects?: string[];
}
interface SavedVisit {
  version: 1;
  uri: string;
  guest: string;
  revision: string;
  manifest: string;
  mode: number;
  mtimeMs?: number;
  rootId?: string;
  files: { entry: WorkFolderEntry; stamp: string }[];
}
const read = <T>(file: string): T => JSON.parse(readFileSync(file, "utf8")) as T;
const write = (file: string, value: unknown) => writeFileAtomic(file, JSON.stringify(value), { mode: 0o600 });

export function guestFolderDir(path: string, state = ENGINE_FOLDER_STATE): string {
  if (
    !isAbsolute(path) ||
    path !== resolve(path) ||
    path === "/" ||
    path === "/data" ||
    path === "/home" ||
    path === "/home/dog" ||
    path.startsWith("/proc/") ||
    path.startsWith("/sys/") ||
    path.startsWith("/dev/") ||
    state === path ||
    state.startsWith(path + sep) ||
    path.startsWith(state + sep)
  )
    throw new Error("Invalid assigned working folder");
  return join(state, folderHash(path));
}

function ensureRealDirectory(path: string): void {
  const parent = dirname(path);
  if (!existsSync(parent)) ensureRealDirectory(parent);
  if (!existsSync(path)) {
    try {
      mkdirSync(path, { mode: 0o700 });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
  }
  if (!lstatSync(path).isDirectory() || realpathSync(path) !== path)
    throw new Error("Working folder route passes through a symbolic link");
}

function validateLinks(tree: FolderTree): void {
  validateFolderHardlinks(tree);
  for (const e of tree.entries.values()) {
    if (e.kind !== "link") continue;
    const cwd = e.path.split("/").slice(0, -1),
      todo = materializedWorkFolderLink(e).split("/");
    let followed = 0;
    while (todo.length) {
      const part = todo.shift()!;
      if (!part || part === ".") continue;
      if (part === "..") {
        if (!cwd.length) throw new Error("Working folder link resolves outside its assignment: " + e.path);
        cwd.pop();
        continue;
      }
      const next = tree.entries.get([...cwd, part].join("/"));
      if (next?.kind === "link") {
        if (++followed > 40) break;
        todo.unshift(...materializedWorkFolderLink(next).split("/"));
        continue;
      }
      cwd.push(part);
    }
  }
}

function requireProject(binding: EngineWorkFolder, state: string, project: string, dataRoot: string): void {
  if (dirname(project) !== dataRoot || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(basename(project)))
    throw new Error("Invalid named working project");
  const dir = guestFolderDir(project, state),
    identity = join(dir, "grant.json");
  const known = existsSync(identity) ? read<EngineWorkFolder>(identity) : null;
  if (
    !known ||
    !existsSync(project) ||
    realpathSync(project) !== project ||
    known.path !== project ||
    known.grant.guestId !== binding.grant.guestId ||
    new URL(known.grant.baseUrl).origin !== new URL(binding.grant.baseUrl).origin ||
    !new URL(known.grant.baseUrl).pathname.endsWith("/project-" + folderHash(project)) ||
    !existsSync(join(dir, "checked.json"))
  )
    throw new Error("The shared project has no verified checkout on this computer");
}

function aliasEntries(binding: EngineWorkFolder, state: string, dataRoot: string): Map<string, string> {
  const links = new Map<string, string>();
  for (const alias of binding.aliases ?? []) {
    if (
      binding.path !== join(dataRoot, ".laterdog-owned-work/visible") ||
      !new URL(binding.grant.baseUrl).pathname.endsWith("/loose") ||
      !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(alias.name) ||
      links.has(alias.name)
    )
      throw new Error("Invalid shared project alias in the loose working folder");
    const target = join(dataRoot, alias.name),
      link = "../../" + alias.name;
    if (alias.target !== target && alias.target !== link)
      throw new Error("Shared project alias does not identify its assigned path");
    requireProject(binding, state, target, dataRoot);
    links.set(alias.name, link);
  }
  return links;
}

function reconcileAliases(
  path: string,
  previous: Map<string, string>,
  next: Map<string, string>,
  remote: FolderTree,
): void {
  for (const [name, target] of new Map([...previous, ...next])) {
    const dest = join(path, name),
      s = lstatSync(dest, { throwIfNoEntry: false });
    if (s && (!s.isSymbolicLink() || readlinkSync(dest) !== target))
      throw new Error("A working file conflicts with the shared project alias: " + name);
    if (next.has(name) && remote.entries.has(name))
      throw new Error("A durable working file conflicts with the shared project alias: " + name);
  }
  const old = lstatSync(path, { bigint: true });
  let changed = false;
  for (const [name] of previous)
    if (!next.has(name) && lstatSync(join(path, name), { throwIfNoEntry: false })) {
      unlinkSync(join(path, name));
      changed = true;
    }
  for (const [name, target] of next)
    if (!lstatSync(join(path, name), { throwIfNoEntry: false })) {
      symlinkSync(target, join(path, name));
      changed = true;
    }
  if (changed) utimesSync(path, Number(old.atimeNs / 1000n) / 1e6, Number(old.mtimeNs / 1000n) / 1e6);
}

function onlySocketsAndFifos(path: string): string[] {
  const found = readdirSync(path, { withFileTypes: true });
  return found.every((entry) => entry.isSocket() || entry.isFIFO()) ? found.map((entry) => entry.name) : [];
}

export async function retireEmptyGuestFolder(path: string, state = ENGINE_FOLDER_STATE, onlyIfDeleted = false): Promise<boolean> {
  const directory = guestFolderDir(path, state);
  const identity = join(directory, "grant.json");
  const saved = read<EngineWorkFolder>(identity);
  if (saved.path !== path) throw new Error("Working folder registration differs");
  const store = new FolderStore(saved.grant, grant => write(identity, { ...saved, grant }));
  const head = await store.head();
  if (!head || onlyIfDeleted && head.state !== "tombstone") return false;
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (entry && !entry.isDirectory()) throw new Error("Working folder root changed");
  if (entry) {
    const left = onlySocketsAndFifos(path);
    if (left.length) {
      await store.requireEmpty(head);
      for (const name of left) unlinkSync(join(path, name));
    }
    rmdirSync(path);
  }
  try {
    await store.removeEmpty(head);
  } catch (error) {
    if (entry) ensureRealDirectory(path);
    throw error;
  }
  for (const name of ["checked.json", "rebuilding.json", "grant.json"]) rmSync(join(directory, name), { force: true });
  return true;
}

export async function syncFolder(
  binding: EngineWorkFolder,
  state = ENGINE_FOLDER_STATE,
  signal?: AbortSignal,
  progress = () => {},
  dataRoot = "/data",
  purpose: "checkout" | "save" = "checkout",
): Promise<{ revision: string; manifest: string; changed: boolean }> {
  const dir = guestFolderDir(binding.path, state);
  ensureRealDirectory(dir);
  const identity = join(dir, "grant.json"),
    snapshot = join(dir, "checked.json");
  const prior = existsSync(identity) ? read<EngineWorkFolder>(identity) : undefined;
  if (
    prior &&
    (prior.path !== binding.path ||
      prior.grant.baseUrl !== binding.grant.baseUrl ||
      prior.grant.guestId !== binding.grant.guestId)
  )
    throw new Error("Working folder assignment differs from the existing guest checkout");
  const previousAliases = new Map((prior?.aliases ?? []).map((alias) => [alias.name, "../../" + alias.name]));
  if (binding.aliases === undefined && prior?.aliases) binding = { ...binding, aliases: prior.aliases };
  if (binding.linkProjects === undefined && prior?.linkProjects)
    binding = { ...binding, linkProjects: prior.linkProjects };
  const projects = binding.linkProjects ?? [];
  for (const project of projects) requireProject(binding, state, project, dataRoot);
  const linkFor = (entry: Extract<WorkFolderEntry, { kind: "link" }>) => {
    const inert = materializedWorkFolderLink(entry);
    if (entry.scopedTarget !== null) return inert;
    const from = dirname(join(binding.path, entry.path)),
      to = resolve(from, entry.target);
    const project = projects.find((p) => p === to || to.startsWith(p + sep));
    if (!project) return inert;
    try {
      const actual = realpathSync(to);
      return actual === project || actual.startsWith(project + sep) ? relative(from, to) : inert;
    } catch (error) {
      if (["ENOENT", "ELOOP", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return inert;
      throw error;
    }
  };
  const aliases = aliasEntries(binding, state, dataRoot);
  const store = new FolderStore(binding.grant, (grant) => write(identity, { ...binding, grant }), signal, progress);
  if (!prior) write(identity, binding);
  const saved = existsSync(snapshot) ? read<SavedVisit>(snapshot) : undefined;
  if (saved && (saved.version !== 1 || saved.uri !== binding.grant.baseUrl || saved.guest !== binding.grant.guestId))
    throw new Error("Working folder checkpoint belongs to another assignment");
  const before: FolderVisit | undefined = saved
    ? {
        tree: {
          mode: saved.mode,
          mtimeMs: saved.mtimeMs,
          entries: new Map(saved.files.map((f) => [f.entry.path, f.entry])),
        },
        stamps: new Map(saved.files.map((f) => [f.entry.path, f.stamp])),
      }
    : undefined;
  const present = existsSync(binding.path);
  const rebuilding = join(dir, "rebuilding.json");
  if (!present) {
    write(rebuilding, { path: binding.path });
    ensureRealDirectory(binding.path);
  }
  const root = lstatSync(binding.path, { bigint: true });
  const rootId = [root.dev, root.ino].join(":");
  const keptAside = new Set<string>();
  for (let attempt = 0; attempt < 4; attempt++) {
    const head = await store.head();
    if (!head || head.state !== "live" || !head.manifest)
      throw new FolderGone(
        head?.state === "tombstone"
          ? "The assigned working folder was deleted in durable storage. The computer's files were preserved."
          : "The assigned working folder has not been published yet",
      );
    const known = saved?.revision === head.revision && saved.manifest === head.manifest && before;
    const remote = known ? before.tree : await store.tree(head.manifest);
    if (known) await store.rememberStored(remote, head.manifest);
    validateLinks(remote);
    reconcileAliases(binding.path, previousAliases, aliases, remote);
    write(identity, { ...binding, grant: store.grant });
    const local = await visitFolder(binding.path, before, progress, remote, aliases, linkFor);
    validateLinks(local.tree);
    const replaced = existsSync(rebuilding) || Boolean(saved?.rootId && saved.rootId !== rootId);
    const owner = new URL(binding.grant.baseUrl).pathname.match(/\/api\/work-folders\/v1\/([^/]+)\/dog$/)?.[1];
    const priorMirror = !before && owner && binding.path === join(dataRoot, ".laterdog", "workspaces", owner)
      ? preserveUntrackedMemoryMirror(local.tree, remote)
      : undefined;
    const base = replaced ? undefined : before?.tree;
    const mine = priorMirror?.tree ?? local.tree;
    const clashes = clashingFiles(base, mine, remote).filter((key) => !keptAside.has(key) && !priorMirror?.originalPaths.has(key) && local.tree.entries.has(key));
    if (clashes.length) {
      for (const key of clashes) {
        copyFileSync(join(binding.path, key), join(binding.path, keptAsideName(key)), fsConstants.COPYFILE_EXCL);
        keptAside.add(key);
      }
      attempt--;
      continue;
    }
    const next = mergeFolder(base, mine, remote, keptAside);
    validateLinks(next);
    let current = head;
    if (!equalTree(next, remote)) {
      await uploadChanged(store, binding.path, local, next, remote, priorMirror?.originalPaths);
      const after = await visitFolder(binding.path, local, progress, undefined, aliases, linkFor);
      if (!equalTree(after.tree, local.tree))
        throw new Error("Working folder changed while a checkpoint was being prepared");
      const committed = await store.publish(next, head.revision);
      if (!committed) continue;
      current = committed;
    }
    if (!current.manifest) throw new Error("Working folder head disappeared");
    if (purpose === "save" && !equalTree(local.tree, next))
      return { revision: current.revision, manifest: current.manifest, changed: current.revision !== head.revision };
    const arrivals = join(dir, "arrived");
    mkdirSync(arrivals, { recursive: true, mode: 0o700 });
    await applyFolder(store, binding.path, local, next, linkFor, arrivals);
    rmSync(arrivals, { recursive: true, force: true });
    const final = await visitFolder(binding.path, local, progress, next, aliases, linkFor);
    if (!equalTree(final.tree, next))
      throw new Error(
        "Working folder changed while the durable checkout was arriving. Its current contents are retained.",
      );
    write(snapshot, {
      version: 1,
      uri: binding.grant.baseUrl,
      guest: binding.grant.guestId,
      revision: current.revision,
      manifest: current.manifest,
      mode: next.mode,
      rootId,
      mtimeMs: next.mtimeMs,
      files: [...next.entries.values()].map((entry) => ({ entry, stamp: final.stamps.get(entry.path)! })),
    } satisfies SavedVisit);
    if (existsSync(rebuilding)) unlinkSync(rebuilding);
    return { revision: current.revision, manifest: current.manifest, changed: current.revision !== head.revision };
  }
  throw new Error("The durable working folder changed concurrently. Both copies were preserved.");
}
