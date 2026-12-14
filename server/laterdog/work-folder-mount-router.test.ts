import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { WorkFolderLayout } from "../../shared/work-folder-layout.ts";
import { assignedCwd, engineFolderScopes, linkedProjects, projectFolderId, projectLink, scopeForPath, type FolderScope } from "./work-folder-locations.ts";
import { WorkFolderNamespace } from "./work-folder-namespace.ts";
import { WorkFolderMountRouter } from "./work-folder-mount-router.ts";
import { DurableFolderRead } from "./work-folder-durable-read.ts";

const data = "/data/.laterdog";
const layout: WorkFolderLayout = {
  dogs: ["lab", "pup"], tasks: { lab: ["build"] },
  projects: [
    { path: "/data/shared", owner: "pup", members: ["lab"] },
    { path: "/data/other", owner: "pup", members: [] },
  ],
  loose: { owner: "lab", members: [], names: ["notes.txt"] },
  links: { "lab/task-build": ["/data/shared", "/data/other"] },
};

describe("working folder placement", () => {
  it("limits historical link dependencies to projects already shared with the dog", () => {
    const cwd = data + "/task-workspaces/lab/build";
    const task = scopeForPath(layout, data, cwd, "lab")!;
    expect(linkedProjects(layout, data, task, "lab").map(item => item.path)).toEqual(["/data/shared"]);
    expect(projectLink(layout, data, task, "link", "/data/shared/example")).toBe("/run/laterdog-work-folders/tree/" + projectFolderId("/data/shared") + "/example");
    expect(projectLink(layout, data, task, "link", "/data/other/private")).toBeNull();
    const scopes = engineFolderScopes(layout, data, { botId: "lab", cwd, roots: [{ id: "workspace", path: cwd, writable: true }] });
    expect(scopes.map(item => item.id)).toEqual([projectFolderId("/data/shared"), "dog", "task-build"]);
    expect(scopeForPath(layout, data, cwd, "pup")).toBeNull();
    expect(assignedCwd(layout, data, "lab", "/data")).toBe("/data/.laterdog-owned-work/visible");
    expect(() => assignedCwd(layout, data, "pup", "/data")).toThrow();
  });
});

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
  vi.unstubAllGlobals();
});

it("allows a new empty cold folder to be listed and removed without starting a computer", async () => {
  const dir = mkdtempSync(join(tmpdir(), "folder-mount-"));
  folders.push(dir);
  const names = new WorkFolderNamespace(layout, dir, join(dir, "visible"));
  const open = vi.fn(async () => { throw Error("unexpected computer start"); });
  const remove = vi.fn(async () => {});
  const entries = JSON.stringify({ v: 1, kind: "entries", entries: [] });
  const hash = (value: string) => createHash("sha256").update(value).digest("hex");
  const manifest = JSON.stringify({ v: 1, kind: "root", mode: 0o700, entries: hash(entries) });
  const head = { manifest: hash(manifest) };
  const create = vi.fn(async () => {});
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (url.endsWith("/head")) return Response.json(head);
    if (url.endsWith(hash(manifest))) return new Response(manifest);
    if (url.endsWith(hash(entries))) return new Response(entries);
    throw Error("Unexpected cold read");
  }));
  const router = new WorkFolderMountRouter(names, open, remove, 1000, 1000, () => {}, async () => new DurableFolderRead("https://test.invalid", "scoped", 1000, 1000), undefined, create);
  const path = "dogs/new";
  const send = (op: string, handle?: string) => router.dispatch({ op, path, root: "work-folders", handle });
  const made = await send("mkdir");
  expect(made.ok).toBe(true);
  expect(create).toHaveBeenCalledOnce();
  await expect(send("mkdir")).rejects.toHaveProperty("code", "EEXIST");
  expect((await send("getattr")).attr).toMatchObject({ ino: (made.attr as {ino:string}).ino });
  const handle = (await send("opendir")).handle;
  expect(handle).toBeTruthy();
  expect(await send("readdir", handle)).toEqual({ ok: true, entries: [] });
  await send("releasedir", handle);
  expect(await send("rmdir")).toEqual({ ok: true });
  await expect(send("getattr")).rejects.toHaveProperty("code", "ENOENT");
  expect(open).not.toHaveBeenCalled();
  expect(remove).toHaveBeenCalledOnce();
  await router.close();
});

it("restores the namespace after an unsuccessful metadata write", () => {
  const dir = mkdtempSync(join(tmpdir(), "folder-names-"));
  const names = new WorkFolderNamespace(layout, dir, join(dir, "visible"));
  rmSync(dir, { recursive: true });
  expect(() => names.update("dogs/new", true)).toThrow();
  expect(names.resolve("dogs/new")).toBeNull();
});

it("closes pending guest operations even when the transport never acknowledges a close", async () => {
  const { EventEmitter } = await import("node:events");
  const { GuestFsChannel } = await import("./work-folder-guest-fs.ts");
  const link = Object.assign(new EventEmitter(), { send: vi.fn(), close: vi.fn() });
  const channel = new GuestFsChannel(link);
  link.emit("line", '{"ready":true,"version":1}');
  await channel.ready;
  const pending = channel.call({ op: "getattr", root: "dog", path: "" });
  channel.close();
  await expect(pending).rejects.toHaveProperty("code", "EIO");
});

it("keeps an idle dog folder open after saving it, so the next look does not reopen and re-check it out", async () => {
  vi.useFakeTimers();
  try {
    const dir = mkdtempSync(join(tmpdir(), "folder-mount-"));
    folders.push(dir);
    const names = new WorkFolderNamespace(layout, dir, join(dir, "visible"));
    const close = vi.fn();
    const checkpoint = vi.fn(async () => {});
    const open = vi.fn(async () => ({ channel: { closed: false, close, call: async () => ({ ok: true, attr: { ino: "7", mode: 0o100600, size: "1" } }) }, checkpoint }));
    const router = new WorkFolderMountRouter(names, open as never, vi.fn(async () => {}), 1000, 1000, () => {}, async () => null);
    const look = () => router.dispatch({ op: "getattr", path: "dogs/lab/MEMORY.md", root: "work-folders" });
    await look();
    expect(open).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(60_000);
    await look();
    expect(open).toHaveBeenCalledOnce();
    expect(close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(11 * 60_000);
    expect(close).toHaveBeenCalledOnce();
    await look();
    expect(open).toHaveBeenCalledTimes(2);
    await router.close();
  } finally { vi.useRealTimers(); }
});

it("reconnects a dog folder whose computer connection was lost instead of answering EIO until the home restarts, and saves what was written before the loss", async () => {
  vi.useFakeTimers();
  try {
    const dir = mkdtempSync(join(tmpdir(), "folder-mount-"));
    folders.push(dir);
    const names = new WorkFolderNamespace(layout, dir, join(dir, "visible"));
    const sessions: { closed: boolean; reason?: string; checkpoint: ReturnType<typeof vi.fn> }[] = [];
    const open = vi.fn(async () => {
      const session = { closed: false, reason: undefined as string | undefined, checkpoint: vi.fn(async () => {}) };
      sessions.push(session);
      const channel = {
        get closed() { return session.closed; },
        get reason() { return session.reason; },
        close: vi.fn(),
        call: async (request: { op: string }) => request.op === "mkdir" ? { ok: true, attr: { ino: "9", mode: 0o40700, size: "0" } } : { ok: true, attr: { ino: "7", mode: 0o100600, size: "1" } },
      };
      return { channel, checkpoint: session.checkpoint };
    });
    const said: string[] = [];
    const router = new WorkFolderMountRouter(names, open as never, vi.fn(async () => {}), 1000, 1000, message => said.push(message), async () => null);
    const send = (op: string, path: string) => router.dispatch({ op, path, root: "work-folders", mode: 0o700 });
    await send("mkdir", "dogs/lab/notes");
    expect(open).toHaveBeenCalledOnce();
    sessions[0]!.closed = true;
    sessions[0]!.reason = "relay exited 1: computer went to sleep";
    expect((await send("mkdir", "dogs/lab/memory")).ok).toBe(true);
    expect(open).toHaveBeenCalledTimes(2);
    expect(said.join("\n")).toContain("relay exited 1: computer went to sleep");
    await vi.advanceTimersByTimeAsync(6_000);
    expect(sessions[0]!.checkpoint).not.toHaveBeenCalled();
    expect(sessions[1]!.checkpoint).toHaveBeenCalled();
    expect((await send("getattr", "dogs/lab/memory")).ok).toBe(true);
    expect(open).toHaveBeenCalledTimes(2);
    await router.close();
  } finally { vi.useRealTimers(); }
});

it("drops a lost idle connection without waking the computer, and saves its unsaved changes through a new one when a save is asked for", async () => {
  vi.useFakeTimers();
  try {
    const dir = mkdtempSync(join(tmpdir(), "folder-mount-"));
    folders.push(dir);
    const names = new WorkFolderNamespace(layout, dir, join(dir, "visible"));
    const sessions: { closed: boolean; checkpoint: ReturnType<typeof vi.fn> }[] = [];
    const open = vi.fn(async () => {
      const session = { closed: false, checkpoint: vi.fn(async () => { if (session.closed) throw Object.assign(new Error("closed"), { code: "EIO" }); }) };
      sessions.push(session);
      return { channel: { get closed() { return session.closed; }, reason: "process stream closed", close: vi.fn(), call: async () => ({ ok: true, attr: { ino: "9", mode: 0o40700, size: "0" } }) }, checkpoint: session.checkpoint };
    });
    const said: string[] = [];
    const router = new WorkFolderMountRouter(names, open as never, vi.fn(async () => {}), 1000, 1000, message => said.push(message), async () => null);
    await router.dispatch({ op: "mkdir", path: "dogs/lab/notes", root: "work-folders", mode: 0o700 });
    sessions[0]!.closed = true;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(open).toHaveBeenCalledOnce();
    expect(said.filter(line => line.includes("checkpoint pending"))).toEqual([]);
    expect(said.filter(line => line.includes("was lost"))).toHaveLength(1);
    await router.checkpoint();
    expect(open).toHaveBeenCalledTimes(2);
    expect(sessions[1]!.checkpoint).toHaveBeenCalledOnce();
    await router.close();
  } finally { vi.useRealTimers(); }
});

it("says why a guest folder connection closed, with what the helper printed", async () => {
  const { EventEmitter } = await import("node:events");
  const { GuestFsChannel } = await import("./work-folder-guest-fs.ts");
  const link = Object.assign(new EventEmitter(), { send: vi.fn(), close: vi.fn() });
  const channel = new GuestFsChannel(link);
  link.emit("diagnostic", "open /data/.laterdog/workspaces/lab: no such file or directory\n");
  link.emit("close", "relay exited 1");
  await expect(channel.ready).rejects.toHaveProperty("code", "EIO");
  expect(channel.closed).toBe(true);
  expect(channel.reason).toBe("relay exited 1: open /data/.laterdog/workspaces/lab: no such file or directory");
});

it("answers looks from storage while a dog folder is still opening on its computer for a write, then from the computer once it has written", async () => {
  vi.useFakeTimers();
  try {
    const dir = mkdtempSync(join(tmpdir(), "folder-mount-"));
    folders.push(dir);
    const names = new WorkFolderNamespace(layout, dir, join(dir, "visible"));
    const OPEN_MS = 9_400;
    const guestCalls: string[] = [];
    const open = vi.fn(() => new Promise(resolve => setTimeout(() => resolve({
      channel: { closed: false, close: vi.fn(), call: async (request: { op: string }) => { guestCalls.push(request.op); return { ok: true, handle: request.op === "create" ? "g1" : undefined, attr: { ino: "7", mode: 0o100600, size: "1" } }; } },
      checkpoint: vi.fn(async () => {}),
    }), OPEN_MS)));
    const stored = { lookup: vi.fn(async () => ({ item: { kind: "dir" } })), attr: () => ({ ino: "1", mode: 0o40700, size: "0" }), operate: vi.fn(async () => ({ ok: true, attr: { ino: "1", mode: 0o40700, size: "0" } })) };
    const router = new WorkFolderMountRouter(names, open as never, vi.fn(async () => {}), 1000, 1000, () => {}, async () => stored as never);
    const look = () => router.dispatch({ op: "getattr", path: "dogs/lab", root: "work-folders" });
    const write = router.dispatch({ op: "create", path: "dogs/lab/memory/today.md", root: "work-folders", flags: 65, mode: 0o600 });
    await vi.advanceTimersByTimeAsync(1_000);
    const began = Date.now();
    expect((await look()).ok).toBe(true);
    expect(Date.now() - began).toBe(0);
    expect(guestCalls).toEqual([]);
    await vi.advanceTimersByTimeAsync(OPEN_MS);
    expect((await write).ok).toBe(true);
    expect(guestCalls).toEqual(["create"]);
    await look();
    expect(guestCalls).toEqual(["create", "getattr"]);
    expect(open).toHaveBeenCalledOnce();
    await router.close();
  } finally { vi.useRealTimers(); }
});

describe("a folder list that a home restart left behind", () => {
  const missing = () => Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  const stored = {
    lookup: vi.fn(async (inside: string) => {
      if (inside === "" || inside === "memory") return { item: { kind: "dir" } };
      if (inside === "MEMORY.md") return { item: { kind: "file", size: 12 } };
      throw missing();
    }),
    attr: (item: { kind: string; size?: number }) => ({ ino: "1", mode: item.kind === "dir" ? 0o40700 : 0o100600, size: String(item.size ?? 0) }),
    operate: vi.fn(async () => ({ ok: true, attr: { ino: "2", mode: 0o100600, size: "12" } })),
  };
  const home = () => {
    const dir = mkdtempSync(join(tmpdir(), "folder-names-"));
    folders.push(dir);
    return dir;
  };
  const listed = (dir: string) => JSON.parse(readFileSync(join(dir, "work-folder-names.json"), "utf8")) as Pick<WorkFolderLayout, "dogs" | "tasks">;
  const serve = (names: WorkFolderNamespace, saved: (scope: FolderScope) => Promise<boolean>) => {
    const open = vi.fn(async () => { throw Error("unexpected computer start"); });
    const create = vi.fn(async () => {});
    const router = new WorkFolderMountRouter(names, open, vi.fn(async () => {}), 1000, 1000, () => {}, async () => stored as never, undefined, create, saved);
    const look = (path: string) => router.dispatch({ op: "getattr", path, root: "work-folders" });
    return { router, open, create, look };
  };

  it("finds a dog folder the list left out in storage, so its notes read after the restart without starting its computer", async () => {
    const dir = home();
    const saved = vi.fn(async (scope: FolderScope) => scope.owner === "zeph" && scope.id === "dog");
    const { router, open, look } = serve(new WorkFolderNamespace(layout, dir, join(dir, "visible")), saved);
    expect(await look("dogs/zeph/MEMORY.md")).toMatchObject({ ok: true, attr: { size: "12" } });
    expect((await look("dogs/zeph")).ok).toBe(true);
    expect(saved).toHaveBeenCalledOnce();
    expect(saved.mock.calls[0]![0]).toMatchObject({ owner: "zeph", id: "dog", path: join(dir, "workspaces", "zeph") });
    expect(open).not.toHaveBeenCalled();
    expect(listed(dir).dogs).toEqual(["lab", "pup", "zeph"]);
    await router.close();
  });

  it("finds a chat folder the list left out, under a dog the list also left out", async () => {
    const dir = home();
    const saved = vi.fn(async (scope: FolderScope) => scope.owner === "zeph" && (scope.id === "dog" || scope.id === "task-chat"));
    const { router, look } = serve(new WorkFolderNamespace(layout, dir, join(dir, "visible")), saved);
    expect((await look("tasks/zeph")).ok).toBe(true);
    expect((await look("tasks/zeph/chat/MEMORY.md")).ok).toBe(true);
    await expect(look("tasks/zeph/other")).rejects.toHaveProperty("code", "ENOENT");
    expect(saved.mock.calls.map(([scope]) => scope.id)).toEqual(["dog", "task-chat", "task-other"]);
    expect(listed(dir).tasks).toEqual({ lab: ["build"], zeph: ["chat"] });
    await router.close();
  });

  it("answers a folder storage never saved as missing, asks storage once for a while, and still lets it be made", async () => {
    const dir = home();
    const saved = vi.fn(async () => false);
    const { router, create, look } = serve(new WorkFolderNamespace(layout, dir, join(dir, "visible")), saved);
    await expect(look("dogs/ghost/MEMORY.md")).rejects.toHaveProperty("code", "ENOENT");
    await expect(look("dogs/ghost")).rejects.toHaveProperty("code", "ENOENT");
    expect(saved).toHaveBeenCalledOnce();
    expect((await router.dispatch({ op: "mkdir", path: "dogs/ghost", root: "work-folders" })).ok).toBe(true);
    expect(create).toHaveBeenCalledOnce();
    expect((await look("dogs/ghost")).ok).toBe(true);
    await router.close();
  });

  it("does not call a folder missing when storage cannot say", async () => {
    const dir = home();
    const saved = vi.fn(async () => { throw Object.assign(new Error("storage unreachable"), { code: "EIO" }); });
    const { router, look } = serve(new WorkFolderNamespace(layout, dir, join(dir, "visible")), saved);
    await expect(look("dogs/zeph/MEMORY.md")).rejects.toHaveProperty("code", "EIO");
    await expect(look("dogs/zeph/MEMORY.md")).rejects.toHaveProperty("code", "EIO");
    expect(saved).toHaveBeenCalledTimes(2);
    await router.close();
  });

  it("reads the list the restore brings back after the folder service started, and a later change keeps every folder in it", async () => {
    const dir = home();
    const names = new WorkFolderNamespace(layout, dir, join(dir, "visible"));
    writeFileSync(join(dir, "work-folder-names.json"), JSON.stringify({ dogs: ["lab", "pup", "zeph", "wow"], tasks: { lab: ["build"], zeph: ["chat"] } }));
    const saved = vi.fn(async () => false);
    const { router, look } = serve(names, saved);
    expect((await look("dogs/zeph/MEMORY.md")).ok).toBe(true);
    expect((await look("tasks/zeph/chat")).ok).toBe(true);
    expect(saved).not.toHaveBeenCalled();
    expect((await router.dispatch({ op: "mkdir", path: "dogs/new", root: "work-folders" })).ok).toBe(true);
    expect(listed(dir)).toEqual({ dogs: ["lab", "pup", "zeph", "wow", "new"], tasks: { lab: ["build"], zeph: ["chat"] } });
    await router.close();
  });
});
