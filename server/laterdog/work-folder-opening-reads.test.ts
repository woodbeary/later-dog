import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { WorkFolderLayout } from "../../shared/work-folder-layout.ts";
import { coldViews } from "./cold-views.ts";
import type { GuestFolderAccess } from "./work-folder-guest-fs.ts";
import { WorkFolderMountRouter } from "./work-folder-mount-router.ts";
import { WorkFolderNamespace } from "./work-folder-namespace.ts";
import { METADATA_OPERATION_MS, withOperationDeadline } from "./work-folder-op-deadline.ts";

const layout: WorkFolderLayout = { dogs: ["lab"], tasks: {}, projects: [], loose: { owner: "lab", members: [], names: [] }, links: {} };
const folders: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function storedView() {
  const items: Record<string, { kind: string; path: string; size?: number }> = {
    "": { kind: "dir", path: "" },
    "MEMORY.md": { kind: "file", path: "MEMORY.md", size: 6 },
  };
  return {
    lookup: vi.fn(async (inside: string) => {
      const item = items[inside];
      if (!item) throw Object.assign(new Error("missing"), { code: "ENOENT" });
      return { item };
    }),
    attr: (item: { kind: string; size?: number }) => ({ ino: "5", mode: item.kind === "dir" ? 0o40700 : 0o100600, size: String(item.size ?? 0) }),
    operate: vi.fn(async (leaf: { item: { kind: string } }, request: { op: string }) => {
      if (request.op === "readdir") return { ok: true, entries: [{ name: "MEMORY.md", ino: "5", mode: 0o100600 }] };
      if (request.op === "read") return { ok: true, data: Buffer.from("saved\n").toString("base64") };
      return { ok: true, attr: { ino: "5", mode: leaf.item.kind === "dir" ? 0o40700 : 0o100600, size: "6" } };
    }),
  };
}

it("answers reads from storage while a running computer is still opening the folder, holds writes for the open, and goes back to the computer after it", async () => {
  vi.useFakeTimers();
  const dir = mkdtempSync(join(tmpdir(), "folder-opening-"));
  folders.push(dir);
  const names = new WorkFolderNamespace(layout, dir, join(dir, "visible"));
  let opened: (access: GuestFolderAccess) => void = () => {};
  const signals: AbortSignal[] = [];
  const open = vi.fn((_scope: unknown, signal?: AbortSignal) => { if (signal) signals.push(signal); return new Promise<GuestFolderAccess>((resolve) => { opened = resolve; }); });
  const stored = storedView();
  const computerRunning = vi.fn(async () => false);
  const cold = coldViews(computerRunning, async () => stored);
  const router = new WorkFolderMountRouter(names, open as never, vi.fn(async () => {}), 1000, 1000, () => {}, cold as never);
  const send = (op: string, path: string, extra: Record<string, unknown> = {}) => withOperationDeadline(op, router.dispatch({ op, path, root: "work-folders", ...extra }));

  const write = send("create", "dogs/lab/memory/today.md", { flags: 65, mode: 0o600 });
  let wrote = false;
  void write.then(() => { wrote = true; }, () => { wrote = true; });
  await vi.advanceTimersByTimeAsync(0);
  expect(open).toHaveBeenCalledOnce();

  const began = Date.now();
  expect((await send("getattr", "dogs/lab")).ok).toBe(true);
  expect((await send("getattr", "dogs/lab/MEMORY.md")).attr).toMatchObject({ size: "6" });
  const listing = await send("opendir", "dogs/lab");
  expect((await send("readdir", "dogs/lab", { handle: listing.handle })).entries).toEqual([expect.objectContaining({ name: "MEMORY.md" })]);
  const file = await send("open", "dogs/lab/MEMORY.md", { flags: 0 });
  expect(Buffer.from(String((await send("read", "dogs/lab/MEMORY.md", { handle: file.handle, offset: 0, size: 64 })).data), "base64").toString()).toBe("saved\n");
  await send("release", "dogs/lab/MEMORY.md", { handle: file.handle });
  expect(Date.now() - began).toBeLessThan(METADATA_OPERATION_MS);
  expect(computerRunning).not.toHaveBeenCalled();
  expect(wrote).toBe(false);

  const guestCalls: string[] = [];
  opened({
    channel: { closed: false, close: vi.fn(), call: async (request: { op: string }) => { guestCalls.push(request.op); return { ok: true, handle: request.op === "create" ? "g1" : undefined, attr: { ino: "7", mode: 0o100600, size: "9" } }; } } as never,
    checkpoint: vi.fn(async () => {}),
  });
  expect((await write).ok).toBe(true);
  expect(guestCalls).toEqual(["create"]);
  expect((await send("getattr", "dogs/lab/MEMORY.md")).attr).toMatchObject({ size: "9" });
  expect(guestCalls).toEqual(["create", "getattr"]);
  expect(stored.lookup).toHaveBeenCalledTimes(4);
  expect(signals[0]!.aborted).toBe(false);
  await router.close();
});

it("stops a folder that is still opening when the folder service closes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "folder-opening-"));
  folders.push(dir);
  const names = new WorkFolderNamespace(layout, dir, join(dir, "visible"));
  const signals: AbortSignal[] = [];
  const open = vi.fn((_scope: unknown, signal: AbortSignal) => {
    signals.push(signal);
    return new Promise<GuestFolderAccess>((_, reject) => signal.addEventListener("abort", () => reject(Object.assign(new Error("cancelled"), { code: "ECANCELED" }))));
  });
  const router = new WorkFolderMountRouter(names, open as never, vi.fn(async () => {}), 1000, 1000, () => {}, async () => null);
  const write = router.dispatch({ op: "mkdir", path: "dogs/lab/notes", root: "work-folders", mode: 0o700 });
  void write.catch(() => {});
  await new Promise((resolve) => setImmediate(resolve));
  await router.close();
  expect(signals[0]!.aborted).toBe(true);
  await expect(write).rejects.toHaveProperty("code", "ECANCELED");
});
