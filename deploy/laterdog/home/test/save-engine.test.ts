import { spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, linkSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { folderExclusions, folderMounts, legacyWorkFolderScope } from "../runtime/work-folder-mounts.mjs";
import { chosenSaveEngine, clearLeftovers, engineSnapshot, SaveEngineFailed, SAVE_ENGINE_SWITCH } from "../runtime/save-engine.mjs";
import { CHUNK_BYTES, parseManifest, snapshot } from "../runtime/sync.mjs";

const ENGINE = process.env.LATERDOG_SAVE_ENGINE_BINARY ?? "";

function memoryStore() {
  const blobs = new Map<string, Uint8Array>();
  let manifest: unknown = null;
  const asked: string[] = [];
  return {
    blobs,
    asked,
    async manifest() {
      return manifest ? parseManifest(JSON.parse(JSON.stringify(manifest))) : null;
    },
    async putManifest(next: unknown) {
      manifest = next;
    },
    async has(hash: string) {
      asked.push(hash);
      return blobs.has(hash);
    },
    async put(hash: string, bytes: Uint8Array) {
      blobs.set(hash, new Uint8Array(bytes));
    },
  };
}

const made: string[] = [];
function folder(): string {
  const path = mkdtempSync(join(tmpdir(), "laterdog-save-engine-"));
  made.push(path);
  return path;
}

afterEach(() => {
  for (const path of made.splice(0)) rmSync(path, { recursive: true, force: true });
});

function varied(root: string) {
  mkdirSync(join(root, ".laterdog", "providers", "claude", "projects"), { recursive: true });
  mkdirSync(join(root, ".laterdog", "workspaces", "dog", "src"), { recursive: true });
  mkdirSync(join(root, "node_modules", "pkg"), { recursive: true });
  mkdirSync(join(root, "code", ".cache"), { recursive: true });
  mkdirSync(join(root, "held.lock"));
  mkdirSync(join(root, "memory-wal"));
  writeFileSync(join(root, "memory-wal", "entry.md"), "kept");
  writeFileSync(join(root, "node_modules", "pkg", "index.js"), "skipped");
  writeFileSync(join(root, "held.lock", "pid"), "1");
  writeFileSync(join(root, ".oauth_refresh.lock"), "skipped");
  writeFileSync(join(root, "empty"), "");
  writeFileSync(join(root, "B.md"), "upper");
  writeFileSync(join(root, "a-b.md"), "dash");
  writeFileSync(join(root, "\u{ff5e}wide"), "wide");
  writeFileSync(join(root, "\u{1f600}face"), "face");
  writeFileSync(join(root, "exactly-one-piece.bin"), Buffer.alloc(CHUNK_BYTES, 7));
  writeFileSync(join(root, "big.bin"), Buffer.alloc(CHUNK_BYTES * 2 + 123, 9));
  writeFileSync(join(root, "same-a.txt"), "the same bytes");
  writeFileSync(join(root, "same-b.txt"), "the same bytes");
  writeFileSync(join(root, "code", ".cache", "a"), "cached");
  linkSync(join(root, "code", ".cache", "a"), join(root, "code", "b"));
  for (let index = 0; index < 70; index += 1) writeFileSync(join(root, ".laterdog", "workspaces", "dog", "src", `f${index}.ts`), `export const n = ${index};\n`);
  writeFileSync(join(root, ".laterdog", "providers", "claude", "projects", "chat.jsonl"), '{"role":"user"}\n');
  symlinkSync("../B.md", join(root, ".laterdog", "link-to-b"));
  symlinkSync("/nowhere/at/all", join(root, "dangling"));
  writeFileSync(join(root, "private.txt"), "mode");
  chmodSync(join(root, "private.txt"), 0o600);
  utimesSync(join(root, "a-b.md"), 1_700_000_000.9999999, 1_700_000_000.9999999);
  const db = new DatabaseSync(join(root, ".laterdog", "messages.db"));
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE rows (body TEXT); INSERT INTO rows VALUES ('first')");
  db.close();
}

function change(root: string) {
  appendFileSync(join(root, ".laterdog", "providers", "claude", "projects", "chat.jsonl"), '{"role":"assistant"}\n');
  writeFileSync(join(root, "new.md"), "new");
  rmSync(join(root, "same-b.txt"));
  const db = new DatabaseSync(join(root, ".laterdog", "messages.db"));
  db.exec("INSERT INTO rows VALUES ('second')");
  db.close();
}

const DATABASE_FOLDERS = new Set([".laterdog"]);
const withoutTime = (manifest: { createdAt: number; entries: Array<{ path: string; type: string; mtimeMs: number }> }) =>
  JSON.stringify({ ...manifest, createdAt: 0, entries: manifest.entries.map((entry) => (entry.type === "dir" && DATABASE_FOLDERS.has(entry.path) ? { ...entry, mtimeMs: 0 } : entry)) });

describe.skipIf(!ENGINE)("the Rust saver against the home's own saver", () => {
  it("writes the same manifest, byte for byte, and stores the same pieces, on a first save and on the save after a change", async () => {
    const root = folder();
    varied(root);
    const node = memoryStore();
    const rust = memoryStore();
    const fromNode = await snapshot(root, node, null, { scratch: folder(), engine: "node" });
    const fromRust = await snapshot(root, rust, null, { scratch: folder(), engine: ENGINE });
    expect(withoutTime(fromRust.manifest)).toBe(withoutTime(fromNode.manifest));
    expect([...rust.blobs.keys()].sort()).toEqual([...node.blobs.keys()].sort());
    expect(fromRust.uploaded).toBe(fromNode.uploaded);
    change(root);
    const nextNode = await snapshot(root, node, fromNode.manifest, { scratch: folder(), engine: "node" });
    const nextRust = await snapshot(root, rust, fromRust.manifest, { scratch: folder(), engine: ENGINE });
    expect(withoutTime(nextRust.manifest)).toBe(withoutTime(nextNode.manifest));
    expect([...rust.blobs.keys()].sort()).toEqual([...node.blobs.keys()].sort());
    expect([nextRust.uploaded, nextRust.written, nextRust.deferred]).toEqual([nextNode.uploaded, nextNode.written, nextNode.deferred]);
    const quiet = await snapshot(root, rust, nextRust.manifest, { scratch: folder(), engine: ENGINE });
    expect(quiet.written).toBe(false);
    expect(quiet.uploaded).toBe(0);
  });

  it("asks the store about the same pieces as the home's own saver", async () => {
    const root = folder();
    varied(root);
    const node = memoryStore();
    const rust = memoryStore();
    const first = await snapshot(root, node, null, { engine: "node" });
    await snapshot(root, rust, null, { engine: ENGINE });
    expect([...rust.asked].sort()).toEqual([...node.asked].sort());
    change(root);
    node.asked.length = 0;
    rust.asked.length = 0;
    await snapshot(root, node, first.manifest, { engine: "node" });
    await snapshot(root, rust, first.manifest, { engine: ENGINE });
    expect([...rust.asked].sort()).toEqual([...node.asked].sort());
  });

  it("leaves mounted folders out and keeps hard links inside a working folder exactly as the home's own saver does", async () => {
    const root = folder();
    varied(root);
    mkdirSync(join(root, "project"));
    writeFileSync(join(root, "project", "code"), "project");
    const layout = { dogs: ["dog"], tasks: {}, projects: [{ path: join(root, "project"), owner: "dog", members: [] }] };
    const exclude = folderExclusions(folderMounts(root, { v: 1, mode: "folders", layout, baselineManifest: "a".repeat(64), verification: "b".repeat(64) }));
    const node = await snapshot(root, memoryStore(), null, { exclude, engine: "node" });
    const rust = await snapshot(root, memoryStore(), null, { exclude, engine: ENGINE });
    expect(withoutTime(rust.manifest)).toBe(withoutTime(node.manifest));
    expect(rust.manifest.entries.some((entry: { path: string }) => entry.path.startsWith("project") || entry.path.startsWith(".laterdog/workspaces"))).toBe(false);
    const legacy = { v: 1, mode: "legacy", layout: { ...layout, projects: [{ path: join(root, "code"), owner: "dog", members: [] }] }, baselineManifest: "a".repeat(64), verification: "b".repeat(64) };
    const exactScope = legacyWorkFolderScope(root, legacy);
    const scopedNode = await snapshot(root, memoryStore(), null, { exactScope, engine: "node" });
    const scopedRust = await snapshot(root, memoryStore(), null, { exactScope, engine: ENGINE });
    expect(withoutTime(scopedRust.manifest)).toBe(withoutTime(scopedNode.manifest));
    expect(scopedRust.manifest.entries.find((entry: { path: string }) => entry.path === "code/b").hardlink).toBe("code/.cache/a");
  });

  it("reads a file far larger than one piece in pieces, so its memory stays near one piece per upload", async () => {
    const root = folder();
    writeFileSync(join(root, "huge.bin"), Buffer.alloc(CHUNK_BYTES * 12, 3));
    const result = await engineSnapshot(root, memoryStore(), null, { engine: ENGINE });
    expect(result.manifest.entries[0].chunks.length).toBe(12);
    expect(result.engine.peakMemoryBytes).toBeGreaterThan(0);
    expect(result.engine.peakMemoryBytes).toBeLessThan(CHUNK_BYTES * 6);
  });

  it("holds at most eight large files in memory at once, however many uploads run together", async () => {
    const root = folder();
    for (let index = 0; index < 64; index += 1) writeFileSync(join(root, `part-${index}.bin`), Buffer.alloc(3 * 1024 * 1024, index));
    const result = await engineSnapshot(root, memoryStore(), null, { engine: ENGINE, parallel: 32 });
    expect(result.uploaded).toBe(64);
    expect(result.engine.peakMemoryBytes).toBeLessThan(80 * 1024 * 1024);
  });

  it("says the saver could not run, so the home saves in its own process instead, when the engine is missing or dies", async () => {
    const root = folder();
    writeFileSync(join(root, "a.md"), "a");
    await expect(snapshot(root, memoryStore(), null, { engine: join(root, "no-such-engine") })).rejects.toBeInstanceOf(SaveEngineFailed);
    const dies = join(root, "dies.sh");
    writeFileSync(dies, "#!/bin/sh\nkill -9 $$\n");
    chmodSync(dies, 0o755);
    await expect(snapshot(root, memoryStore(), null, { engine: dies })).rejects.toThrow(/save engine stopped: exit code none, signal SIGKILL/);
  });
});

describe("the saver's own files", () => {
  it("clears what a saver that has stopped left behind, and leaves a running saver's files alone", async () => {
    const work = folder();
    const ended = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
    writeFileSync(join(work, `laterdog-save-${ended.stdout}-entries-1.json`), "[]");
    mkdirSync(join(work, `laterdog-save-${ended.stdout}-abc123`));
    writeFileSync(join(work, `laterdog-save-${process.pid}-entries-2.json`), "[]");
    writeFileSync(join(work, "someone-else.json"), "{}");
    await clearLeftovers(work);
    expect(readdirSync(work).sort()).toEqual([`laterdog-save-${process.pid}-entries-2.json`, "someone-else.json"]);
  });
});

describe("choosing the saver", () => {
  it("uses the Rust saver when it is there and the switch does not say node, and the home's own saver otherwise", () => {
    const home = folder();
    const there = () => true;
    expect(chosenSaveEngine(home, { engine: "/bin/saver", exists: there })).toBe("/bin/saver");
    expect(chosenSaveEngine(home, { engine: "/bin/saver", exists: () => false })).toBe("node");
    writeFileSync(join(home, SAVE_ENGINE_SWITCH), "node\n");
    expect(chosenSaveEngine(home, { engine: "/bin/saver", exists: there })).toBe("node");
    writeFileSync(join(home, SAVE_ENGINE_SWITCH), "rust\n");
    expect(chosenSaveEngine(home, { engine: "/bin/saver", exists: there })).toBe("/bin/saver");
  });
});
