import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { handleWorkFolder, type WorkFolderBucket } from "../../deploy/laterdog/home/src/work-folder-store.ts";
import { workFolderAuthority, type WorkFolderGrant } from "../../shared/work-folder-store.ts";
import { publishInitialWorkFolder } from "./engine-folder-files.ts";
import { syncFolder } from "./engine-folder-sync.ts";
import { ownerFolderStore, seedEmptyFolder, seedNewDogFolder } from "./new-folder-seed.ts";
import { createMountedFolderGate } from "./mounted-folder-gate.ts";
import { prepareTurnFolders } from "./turn-folders.ts";

const origin = "http://127.0.0.1:7491";
const secret = "seed-bootstrap";
const seed = { dirs: ["memory"], files: [{ name: "MEMORY.md", text: "# Memory\n" }] };
const garbage: string[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  while (garbage.length) rmSync(garbage.pop()!, { recursive: true, force: true });
});

function scratch(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "new-folder-seed-")));
  garbage.push(dir);
  return dir;
}

function storage() {
  const objects = new Map<string, { bytes: Uint8Array; etag: string }>();
  const bucket: WorkFolderBucket = {
    async list({ prefix }) { return { objects: [...objects.keys()].filter(k => k.startsWith(prefix)).map(key => ({ key })), truncated: false }; },
    async head(k) { const hit = objects.get(k); return hit ? { size: hit.bytes.byteLength } : null; },
    async get(k) { const hit = objects.get(k); return hit ? { etag: hit.etag, size: hit.bytes.byteLength, body: new Response(Buffer.from(hit.bytes)).body! } : null; },
    async put(k, data, opts) {
      const old = objects.get(k), cond = opts.onlyIf;
      if ("etagMatches" in cond ? old?.etag !== cond.etagMatches : old) return null;
      const bytes = typeof data === "string" ? Buffer.from(data) : data instanceof ReadableStream ? new Uint8Array(await new Response(data).arrayBuffer()) : new Uint8Array(data);
      objects.set(k, { bytes, etag: crypto.randomUUID() });
      return {};
    },
  };
  const calls: string[] = [];
  vi.stubGlobal("fetch", async (url: string, options: RequestInit) => {
    calls.push(`${options?.method ?? "GET"} ${new URL(url).pathname.split("/").slice(6).join("/")}`);
    return handleWorkFolder(new Request(url, options), bucket, "0".repeat(64), origin, secret);
  });
  return { calls };
}

async function guest(owner: string): Promise<WorkFolderGrant> {
  const r = await fetch(`${origin}/api/work-folders/v1/${owner}/dog/grant`, {
    method: "POST", headers: { authorization: "Bearer " + await workFolderAuthority(secret, owner, "dog") }, body: JSON.stringify({ guestId: "cmp_later" }),
  });
  return await r.json() as WorkFolderGrant;
}

async function emptyRoot(owner: string) {
  const store = await ownerFolderStore(origin, secret, owner, "dog");
  const empty = join(scratch(), "empty");
  mkdirSync(empty);
  await publishInitialWorkFolder(empty, store);
  return store;
}

it("writes a brand-new dog's first files straight to storage, and its computer later finds them", async () => {
  storage();
  const store = await emptyRoot("pup");
  expect(await seedEmptyFolder(store, seed)).toBe("seeded");
  const checkout = join(scratch(), "checkout");
  await syncFolder({ path: checkout, grant: await guest("pup") }, join(scratch(), "state"));
  expect(existsSync(join(checkout, "memory"))).toBe(true);
  expect(readFileSync(join(checkout, "MEMORY.md"), "utf8")).toBe("# Memory\n");
});

it("leaves a folder alone once it holds anything, and a folder that does not exist yet", async () => {
  storage();
  const store = await ownerFolderStore(origin, secret, "older", "dog");
  expect(await seedEmptyFolder(store, seed)).toBe("no-root");
  const full = join(scratch(), "full");
  mkdirSync(full);
  writeFileSync(join(full, "notes.md"), "mine");
  await publishInitialWorkFolder(full, store);
  const before = await store.head();
  expect(await seedEmptyFolder(store, seed)).toBe("not-empty");
  expect(await store.head()).toEqual(before);
  expect(await seedEmptyFolder(await emptyRoot("other"), seed)).toBe("seeded");
});

it("does not write behind a running computer's back", async () => {
  const { calls } = storage();
  await emptyRoot("busy");
  calls.length = 0;
  const lines: string[] = [];
  expect(await seedNewDogFolder({ origin, bootstrap: secret, computerRunning: async () => true, report: (line) => lines.push(line) }, "busy", seed)).toBe(false);
  expect(calls).toEqual([]);
  expect(await seedNewDogFolder({ origin, bootstrap: secret, computerRunning: async () => false, report: (line) => lines.push(line) }, "busy", seed)).toBe(true);
  expect(lines.join("\n")).toContain("no computer needed");
});

it("prepares a new dog's first turn with no write through its folder when storage took the seed, and none for a dog that already has its files", async () => {
  const gate = createMountedFolderGate({ probe: async () => ({}), active: () => true });
  const made: string[] = [];
  const written: string[] = [];
  const present = new Set(["/w/new"]);
  let seeded = 0;
  await prepareTurnFolders({ workspace: "/w/new", task: "/t/new/chat", seed: { name: "MEMORY.md", text: "#" }, budgetMs: 1_000, gate, active: true,
    exists: async (path) => present.has(path), makeDir: async (path) => { made.push(path); present.add(path); }, writeNew: async (path) => { written.push(path); },
    seedDirect: async () => { seeded++; present.add("/w/new/memory"); present.add("/w/new/MEMORY.md"); return true; } });
  expect(seeded).toBe(1);
  expect(written).toEqual([]);
  expect(made).toEqual(["/t/new/chat"]);
  made.length = 0;
  await prepareTurnFolders({ workspace: "/w/new", task: "/t/new/chat", seed: { name: "MEMORY.md", text: "#" }, budgetMs: 1_000, gate, active: true,
    exists: async (path) => present.has(path), makeDir: async (path) => { made.push(path); }, writeNew: async (path) => { written.push(path); },
    seedDirect: async () => { seeded++; return true; } });
  expect(seeded).toBe(1);
  expect(made).toEqual([]);
  expect(written).toEqual([]);
});

it("falls back to writing through the folder when storage could not take the seed", async () => {
  const gate = createMountedFolderGate({ probe: async () => ({}), active: () => true });
  const made: string[] = [];
  const written: string[] = [];
  await prepareTurnFolders({ workspace: "/w/a", seed: { name: "MEMORY.md", text: "#" }, budgetMs: 1_000, gate, active: true,
    exists: async () => false, makeDir: async (path) => { made.push(path); }, writeNew: async (path) => { written.push(path); },
    seedDirect: async () => { throw new Error("storage busy"); } });
  expect(made).toEqual(["/w/a", "/w/a/memory"]);
  expect(written).toEqual(["/w/a/MEMORY.md"]);
});

it("seeds a new dog's folder once when its creation and its first turn ask at the same time, and remembers it for the turn that follows", async () => {
  const { calls } = storage();
  await emptyRoot("twins");
  const deps = { origin, bootstrap: secret, computerRunning: async () => false, report: () => {} };
  const [first, second] = await Promise.all([seedNewDogFolder(deps, "twins", seed), seedNewDogFolder(deps, "twins", seed)]);
  expect([first, second]).toEqual([true, true]);
  expect(calls.filter((call) => call.startsWith("POST publish"))).toHaveLength(2);
  calls.length = 0;
  expect(await seedNewDogFolder(deps, "twins", seed)).toBe(true);
  expect(calls).toEqual([]);
});
