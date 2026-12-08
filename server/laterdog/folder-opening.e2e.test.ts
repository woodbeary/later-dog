import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import type { WorkFolderLayout } from "../../shared/work-folder-layout.ts";
import { coldViews } from "./cold-views.ts";
import { createMountGuard, MountDown } from "./mount-guard.ts";
import { GuestFsChannel, openGuestFolder, type FolderMachine, type FsRequest, type SyncFolder } from "./work-folder-guest-fs.ts";
import { WorkFolderMountRouter } from "./work-folder-mount-router.ts";
import { WorkFolderNamespace } from "./work-folder-namespace.ts";
import { withOperationDeadline } from "./work-folder-op-deadline.ts";

const layout: WorkFolderLayout = { dogs: ["lab"], tasks: {}, projects: [], loose: { owner: "lab", members: [], names: [] }, links: {} };
const timing = { hydrateMs: 2_500, progressMs: 150, stillOpeningEveryMs: 400, opDeadlineMs: 300, coolMs: 200, coolMaxMs: 400 };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function guestLink(files: Map<string, string>) {
  const link = Object.assign(new EventEmitter(), {
    close: () => link.emit("close", "closed"),
    send: (text: string) => {
      const { id, request } = JSON.parse(text) as { id: string; request: FsRequest };
      const response = request.op === "create" ? (files.set(request.path, ""), { ok: true, handle: "g1", attr: { ino: "8", mode: 0o100600, size: "0" } })
        : { ok: true, attr: { ino: "7", mode: request.path ? 0o100600 : 0o40700, size: String(files.get(request.path)?.length ?? 0) } };
      setImmediate(() => link.emit("line", JSON.stringify({ id, response })));
    },
  });
  setImmediate(() => link.emit("line", JSON.stringify({ ready: true, version: 1 })));
  return link;
}

function storedMemory() {
  const items: Record<string, { kind: string; path: string }> = { "": { kind: "dir", path: "" }, "MEMORY.md": { kind: "file", path: "MEMORY.md" }, memory: { kind: "dir", path: "memory" } };
  return {
    lookup: async (inside: string) => {
      const item = items[inside];
      if (!item) throw Object.assign(new Error("missing"), { code: "ENOENT" });
      return { item };
    },
    attr: (item: { kind: string }) => ({ ino: "5", mode: item.kind === "dir" ? 0o40700 : 0o100600, size: item.kind === "dir" ? "0" : "6" }),
    operate: async (leaf: { item: { kind: string } }, request: FsRequest) => {
      if (request.op === "readdir") return { ok: true, entries: [{ name: "MEMORY.md", ino: "5", mode: 0o100600 }, { name: "memory", ino: "6", mode: 0o40700 }] };
      if (request.op === "read") return { ok: true, data: Buffer.from("saved\n").toString("base64") };
      if (["release", "releasedir"].includes(request.op)) return { ok: true };
      return { ok: true, attr: { ino: "5", mode: leaf.item.kind === "dir" ? 0o40700 : 0o100600, size: "6" } };
    },
  };
}

it("keeps a dog's memory readable while its folder opens slowly on a running computer, says it is still opening, and the guard sees it answer on its own", async () => {
  const dir = mkdtempSync(join(tmpdir(), "folder-opening-e2e-"));
  const said: string[] = [];
  const guardSaid: string[] = [];
  const say = (line: string) => said.push(line);
  try {
    const names = new WorkFolderNamespace(layout, dir, join(dir, "visible"));
    const guestFiles = new Map<string, string>();
    const machine = { box: { computerId: "cmp-e2e" } } as FolderMachine;
    let hydrated = false;
    const sync: SyncFolder = async (_machine, _folder, action, options = {}) => {
      if (action !== "hydrate") return undefined;
      const began = Date.now();
      while (Date.now() - began < timing.hydrateMs) {
        if (options.signal?.aborted) throw Object.assign(new Error("cancelled"), { code: "ECANCELED" });
        await sleep(timing.progressMs);
        options.onProgress?.();
      }
      hydrated = true;
      return { lock: 3, visit: 40, upload: timing.hydrateMs - 60, publish: 10, apply: 7 };
    };
    const open = (scope: Parameters<typeof openGuestFolder>[0], signal?: AbortSignal) => openGuestFolder(scope, async () => ({ folder: { path: scope.path, grant: {} as never }, projects: [] }), sync, say, {
      signal, stillOpeningEveryMs: timing.stillOpeningEveryMs, computer: async () => machine,
      helper: async () => ({ install: Promise.resolve("helper"), start: async () => new GuestFsChannel(guestLink(guestFiles) as never) }),
    });
    const cold = coldViews(async () => false, async () => storedMemory());
    const router = new WorkFolderMountRouter(names, open, async () => {}, 1000, 1000, say, cold as never);
    const fs = (op: string, path: string, extra: Record<string, unknown> = {}) => withOperationDeadline(op, router.dispatch({ op, path, root: "work-folders", ...extra }), timing.opDeadlineMs);
    const dogFolder = "dogs/lab";
    const guard = createMountGuard({
      roots: () => ["/mnt"], folders: () => ["/mnt/lab"], timeoutMs: 1_000, writeTimeoutMs: 1_000, coolMs: timing.coolMs, coolMaxMs: timing.coolMaxMs, log: (line) => guardSaid.push(line),
      probe: () => fs("getattr", dogFolder), computerState: async () => "running",
    });

    const write = guard.run("/mnt/lab/memory/today.md", () => fs("create", `${dogFolder}/memory/today.md`, { flags: 65, mode: 0o600 }), { op: "write" });
    await expect(write).rejects.toBeInstanceOf(MountDown);
    expect(guard.trouble("/mnt/lab")).toBe("down");

    const reads = async () => {
      const began = Date.now();
      expect((await fs("getattr", `${dogFolder}/MEMORY.md`)).attr).toMatchObject({ size: "6" });
      const listing = await fs("opendir", `${dogFolder}`);
      expect((await fs("readdir", dogFolder, { handle: listing.handle })).entries).toHaveLength(2);
      await fs("releasedir", dogFolder, { handle: listing.handle });
      const file = await fs("open", `${dogFolder}/MEMORY.md`, { flags: 0 });
      expect(Buffer.from(String((await fs("read", `${dogFolder}/MEMORY.md`, { handle: file.handle, offset: 0, size: 64 })).data), "base64").toString()).toBe("saved\n");
      await fs("release", `${dogFolder}/MEMORY.md`, { handle: file.handle });
      return Date.now() - began;
    };
    expect(await reads()).toBeLessThan(timing.opDeadlineMs);

    const answered = new Promise<number>((resolve) => guard.onAnswer("/mnt/lab", () => resolve(Date.now())));
    const backAt = await answered;
    expect(hydrated).toBe(false);
    expect(guard.trouble("/mnt/lab")).toBeNull();
    expect(guardSaid.filter((line) => line.includes("answers again"))).toHaveLength(1);

    while (!hydrated) {
      expect(await reads()).toBeLessThan(timing.opDeadlineMs);
      await sleep(100);
    }
    await sleep(50);
    expect((await fs("getattr", `${dogFolder}/memory/today.md`)).ok).toBe(true);
    expect(backAt).toBeGreaterThan(0);

    const still = said.filter((line) => / still opening on cmp-e2e after \d+ s /.test(line));
    expect(still.length).toBeGreaterThanOrEqual(3);
    expect(still.at(-1)).toMatch(/\(files, last progress 0 s ago\)$/);
    const openedLine = said.find((line) => / opened on cmp-e2e in /.test(line));
    expect(openedLine).toMatch(/files \d+\.\d s \(lock 0\.0, visit 0\.0, upload 2\.4, publish 0\.0, apply 0\.0\)/);
    guard.close();
    await router.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
