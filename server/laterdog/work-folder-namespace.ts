import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, type Stats } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "../atomic.ts";
import { workFolderLayoutSchema, type WorkFolderLayout } from "../../shared/work-folder-layout.ts";
import { safeWorkFolderPath, validWorkFolderScope } from "../../shared/work-folder-store.ts";
import { projectFolderId, type FolderScope } from "./work-folder-locations.ts";

export function folderError(code: string): Error {
  return Object.assign(new Error(code), { code });
}

export function directoryAttr(name: string, uid: number, gid: number) {
  const ino = BigInt("0x" + createHash("sha256").update(name).digest("hex").slice(0, 15)) + 2n;
  return { ino: ino.toString(), mode: 0o40700, size: "4096", nlink: 2, atimeNs: "0", mtimeNs: "0", ctimeNs: "0", uid, gid };
}

export interface FolderLocation {
  scope: FolderScope;
  inside: string;
}

export interface LostFolderRoot {
  root: string;
  scope: FolderScope;
}

const stampOf = (info: Stats) => `${info.ino}:${info.size}:${info.mtimeMs}`;

function currentStamp(file: string): string | null {
  try {
    return stampOf(lstatSync(file));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export class WorkFolderNamespace {
  readonly dogs: Set<string>;
  readonly tasks: Map<string, Set<string>>;
  readonly projects: Map<string, FolderScope>;
  readonly stateFile: string;
  readonly loose?: FolderScope;
  readonly dataDir: string;
  private readonly initial: WorkFolderLayout;
  private stamp: string | null = null;
  constructor(layout: WorkFolderLayout, dataDir: string, looseDirectory: string) {
    this.dataDir = dataDir;
    this.stateFile = join(dataDir, "work-folder-names.json");
    this.initial = layout;
    this.dogs = new Set();
    this.tasks = new Map();
    this.reload();
    this.projects = new Map(layout.projects.map(project => {
      const id = projectFolderId(project.path);
      return [id, { id, owner: project.owner, path: project.path }];
    }));
    if (layout.loose) this.loose = { owner: layout.loose.owner, id: "loose", path: looseDirectory };
  }
  reload(): void {
    let fd: number | undefined;
    let saved: Pick<WorkFolderLayout, "dogs" | "tasks"> = this.initial;
    let stamp: string | null = null;
    try {
      fd = openSync(this.stateFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const info = fstatSync(fd);
      if (!info.isFile() || info.size > 16 * 1024 * 1024) throw folderError("EINVAL");
      saved = workFolderLayoutSchema.pick({ dogs: true, tasks: true }).parse(JSON.parse(readFileSync(fd, "utf8")));
      stamp = stampOf(info);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
    this.dogs.clear();
    this.tasks.clear();
    for (const dog of saved.dogs) this.dogs.add(dog);
    for (const [owner, threads] of Object.entries(saved.tasks)) this.tasks.set(owner, new Set(threads));
    this.stamp = stamp;
  }
  private follow(): void {
    if (currentStamp(this.stateFile) !== this.stamp) this.reload();
  }
  list(path: string): string[] | null {
    this.follow();
    if (!path) return ["dogs", "tasks", ...this.projects.keys(), ...(this.loose ? ["loose"] : [])];
    if (path === "dogs") return [...this.dogs];
    if (path === "tasks") return [...this.tasks.keys()];
    const [kind, dog, more] = path.split("/");
    if (kind === "tasks" && dog && more === undefined && this.tasks.has(dog)) return [...this.tasks.get(dog)!];
    return null;
  }
  isFolderRoot(path: string): boolean {
    const fields = path.split("/");
    return fields[0] === "dogs" && fields.length === 2 || fields[0] === "tasks" && fields.length === 3;
  }
  newRoot(path: string): FolderScope | null {
    this.follow();
    if (!this.isFolderRoot(path) || !safeWorkFolderPath(path)) return null;
    const [kind, dog, thread] = path.split("/") as [string, string, string?];
    const id = thread ? "task-" + thread : "dog";
    if (!validWorkFolderScope(dog, id) || kind === "tasks" && !this.tasks.has(dog)) throw folderError("ENOENT");
    return { owner: dog, id, path: thread ? join(this.dataDir, "task-workspaces", dog, thread) : join(this.dataDir, "workspaces", dog) };
  }
  resolve(path: string): FolderLocation | null {
    this.follow();
    if (!path) return null;
    if (!safeWorkFolderPath(path)) throw folderError("EINVAL");
    const [kind, dog, thread, ...tail] = path.split("/");
    const project = kind === "loose" ? this.loose : this.projects.get(kind!);
    if (project) return { scope: project, inside: path.slice(kind!.length + 1) };
    if (!dog) return null;
    if (kind === "dogs" && this.dogs.has(dog) && validWorkFolderScope(dog, "dog")) {
      return { scope: { owner: dog, id: "dog", path: join(this.dataDir, "workspaces", dog) }, inside: path.split("/").slice(2).join("/") };
    }
    if (kind === "tasks" && thread && validWorkFolderScope(dog, "task-" + thread) && this.tasks.get(dog)?.has(thread)) {
      return { scope: { owner: dog, id: "task-" + thread, path: join(this.dataDir, "task-workspaces", dog, thread) }, inside: tail.join("/") };
    }
    return null;
  }
  lostRoot(path: string): LostFolderRoot | null {
    this.follow();
    if (!safeWorkFolderPath(path)) return null;
    const [kind, dog, thread] = path.split("/");
    if (!dog) return null;
    const dogFolder = { owner: dog, id: "dog", path: join(this.dataDir, "workspaces", dog) };
    if (kind === "dogs") return this.dogs.has(dog) || !validWorkFolderScope(dog, "dog") ? null : { root: "dogs/" + dog, scope: dogFolder };
    if (kind !== "tasks") return null;
    if (thread === undefined) return this.tasks.has(dog) || !validWorkFolderScope(dog, "dog") ? null : { root: "tasks/" + dog, scope: dogFolder };
    if (this.tasks.get(dog)?.has(thread) || !validWorkFolderScope(dog, "task-" + thread)) return null;
    return { root: `tasks/${dog}/${thread}`, scope: { owner: dog, id: "task-" + thread, path: join(this.dataDir, "task-workspaces", dog, thread) } };
  }
  remember(root: string): void {
    this.follow();
    const [kind, dog, thread, ...rest] = root.split("/");
    if (!dog || rest.length || kind !== "dogs" && kind !== "tasks" || kind === "dogs" && thread !== undefined) throw folderError("EINVAL");
    const undo: (() => void)[] = [];
    if (kind === "dogs" && !this.dogs.has(dog)) {
      this.dogs.add(dog);
      undo.push(() => this.dogs.delete(dog));
    }
    if (kind === "tasks") {
      let threads = this.tasks.get(dog);
      if (!threads) {
        const added = new Set<string>();
        threads = added;
        this.tasks.set(dog, added);
        undo.push(() => { if (this.tasks.get(dog) === added) this.tasks.delete(dog); });
      }
      if (thread !== undefined && !threads.has(thread)) {
        const into = threads;
        into.add(thread);
        undo.push(() => into.delete(thread));
      }
    }
    if (!undo.length) return;
    try {
      this.persist();
    } catch (error) {
      for (const step of undo.reverse()) step();
      throw error;
    }
  }
  update(path: string, add: boolean): void {
    this.follow();
    if (!safeWorkFolderPath(path)) throw folderError("EINVAL");
    const [kind, dog, thread, ...rest] = path.split("/");
    if (!dog || !validWorkFolderScope(dog, thread ? "task-" + thread : "dog") || rest.length) throw folderError("EINVAL");
    let set: Set<string> | undefined;
    let name: string;
    if (kind === "dogs" && !thread) { set = this.dogs; name = dog; }
    else if (kind === "tasks" && thread) { set = this.tasks.get(dog); name = thread; }
    else if (kind === "tasks" && !thread) {
      if (add && this.tasks.has(dog)) throw folderError("EEXIST");
      if (!add && this.tasks.get(dog)?.size) throw folderError("ENOTEMPTY");
      if (!add && !this.tasks.has(dog)) throw folderError("ENOENT");
      const before = this.tasks.get(dog);
      if (add) this.tasks.set(dog, new Set()); else this.tasks.delete(dog);
      try {
        this.persist();
      } catch (error) {
        if (before) this.tasks.set(dog, before); else this.tasks.delete(dog);
        throw error;
      }
      return;
    } else throw folderError("EINVAL");
    if (!set || (!add && !set.has(name))) throw folderError("ENOENT");
    if (add && set.has(name)) throw folderError("EEXIST");
    if (add) set.add(name); else set.delete(name);
    try {
      this.persist();
    } catch (error) {
      if (add) set.delete(name); else set.add(name);
      throw error;
    }
  }
  private persist(): void {
    writeFileAtomic(this.stateFile, JSON.stringify({ dogs: [...this.dogs], tasks: Object.fromEntries([...this.tasks].map(([dog, threads]) => [dog, [...threads]])) }), { mode: 0o644 });
    this.stamp = currentStamp(this.stateFile);
  }
}
