import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, truncateSync, unlinkSync, writeFileSync } from "node:fs";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { ENGINE_FILE_LIMIT, ENGINE_TRANSFER_LIMIT, ENGINE_WINDOW_BYTES, EngineFileReceiver, engineInventory, engineFilePath, fileSnapshotWork, homeWorkRefusal, inventoryWork, streamedTree, workspaceRecovery, matchingTranscriptPrefix, type EngineFile } from "./engine-files.ts";
import { useHomeWorkRoom } from "./volume-space.ts";

const scratch: string[] = [];
function folder() { const path = realpathSync(mkdtempSync(join(tmpdir(), "laterdog-engine-files-"))); scratch.push(path); return path; }
afterEach(() => { useHomeWorkRoom(null); for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true }); });
const file = (text: string, path = "result.txt"): EngineFile => ({ root: "workspace", path, size: Buffer.byteLength(text), mode: 0o600, hash: createHash("sha256").update(text).digest("hex") });

it("copies exact bytes across a checkpoint and can receive a later change", () => {
  const path = folder();
  const receiver = new EngineFileReceiver([{ id: "workspace", path, writable: true }]);
  for (const text of ["hello", "changed"] ) {
    receiver.begin(file(text)); receiver.chunk(Buffer.from(text)); receiver.end();
    expect(readFileSync(join(path, "result.txt"), "utf8")).toBe(text);
  }
});

it("synchronizes all regular files of an assigned workspace within real disk headroom", () => {
  const path = folder();
  const root = { id: "workspace", path, writable: true, streamedTree: true };
  for (const name of [".git/objects/pack/work.pack", "dist/results.txt", ".cache/important.txt", "coverage/actual.txt"]) {
    mkdirSync(join(path, name, ".."), { recursive: true });
    writeFileSync(join(path, name), name);
  }
  expect(engineInventory([root]).filter(f => !f.directory).map(f => f.path).sort()).toEqual([".cache/important.txt", ".git/objects/pack/work.pack", "coverage/actual.txt", "dist/results.txt"]);
  const receiver = new EngineFileReceiver([root]);
  expect(() => receiver.begin({ ...file("outside capacity"), size: Number.MAX_SAFE_INTEGER })).toThrow("Insufficient disk space");
  for (const unsafe of [{ ...root, id: "account" }, { ...root, files: ["selected"] }, { ...root, readOnly: true }, { ...root, writable: false }]) {
    expect(streamedTree(unsafe)).toBe(false);
  }
  symlinkSync("dist/results.txt", join(path, "result"));
  expect(engineInventory([root]).find(file => file.path === "result")?.link).toBe("dist/results.txt");
  symlinkSync("../another-workspace", join(path, "unsafe"));
  expect(() => engineInventory([root])).toThrow("leaves its assigned working folder");
});

it("recovers independent guest work, respects home edits, and leaves ambiguous bytes and permissions intact", () => {
  const saved = file("saved");
  const local = file("new home");
  const guest = file("new guest");
  expect(workspaceRecovery("workspace", [saved], [guest], [saved])).toEqual([{ root: "workspace", path: guest.path, hash: guest.hash, mode: guest.mode }]);
  expect(workspaceRecovery("workspace", [local], [saved], [saved])).toEqual([]);
  expect(workspaceRecovery("workspace", [], [guest], [])).toHaveLength(1);
  expect(workspaceRecovery("workspace", [saved], [], [saved])).toEqual([{ root: "workspace", path: saved.path, hash: undefined, mode: undefined }]);
  expect(() => workspaceRecovery("workspace", [local], [guest], [saved])).toThrow("Both copies were preserved");
  expect(() => workspaceRecovery("workspace", [local], [guest], [])).toThrow("Both copies were preserved");
  expect(() => workspaceRecovery("workspace", [local], [], [saved])).toThrow("Both copies were preserved");
  expect(() => workspaceRecovery("workspace", [{ ...saved, mode: 0o755 }], [guest], [saved])).toThrow("Both copies were preserved");
});

it("keeps a newer home edit and refuses a conflicting deletion", () => {
  const path = folder();
  writeFileSync(join(path, "result.txt"), "before");
  const baseline = engineInventory([{ id: "workspace", path, writable: true }]);
  const receiver = new EngineFileReceiver([{ id: "workspace", path, writable: true }], baseline);
  writeFileSync(join(path, "result.txt"), "new home edit");
  expect(() => receiver.begin(file("remote edit"))).toThrow("newer home copy: workspace/result.txt");
  expect(() => receiver.remove(file("before"))).toThrow("newer home copy: workspace/result.txt");
  expect(readFileSync(join(path, "result.txt"), "utf8")).toBe("new home edit");
});

it("checks again after bytes arrive so a concurrent home edit survives", () => {
  const path = folder();
  writeFileSync(join(path, "result.txt"), "before");
  const roots = [{ id: "workspace", path, writable: true }];
  const receiver = new EngineFileReceiver(roots, engineInventory(roots));
  receiver.begin(file("remote")); receiver.chunk(Buffer.from("remote"));
  writeFileSync(join(path, "result.txt"), "during transfer");
  expect(() => receiver.end()).toThrow("changed while");
  expect(readFileSync(join(path, "result.txt"), "utf8")).toBe("during transfer");
});

it("admits the selected native file by available disk and keeps ordinary inventory bounded", () => {
  const path = folder();
  const session = { id: "session", path, writable: true, transcript: true, files: ["selected.jsonl"] };
  writeFileSync(join(path, "selected.jsonl"), "");
  truncateSync(join(path, "selected.jsonl"), ENGINE_TRANSFER_LIMIT + 1);
  writeFileSync(join(path, "other.dat"), "workspace input");
  const ordinary = { id: "workspace", path, writable: true, files: ["other.dat"] };
  const inventory = engineInventory([session, ordinary]);
  expect(inventory.map(file => file.size)).toEqual([ENGINE_TRANSFER_LIMIT + 1, 15]);
  expect(() => engineInventory([{ ...session, files: ["selected.jsonl", "other.dat"] }])).toThrow("too large");
  const receiver = new EngineFileReceiver([session], inventory);
  expect(() => receiver.begin({ ...inventory[0], size: Number.MAX_SAFE_INTEGER })).toThrow("Insufficient disk space");
  expect(() => receiver.begin({ ...inventory[0], size: Number.MAX_SAFE_INTEGER + 1 })).toThrow("Invalid engine file metadata");
  expect(readdirSync(path).sort()).toEqual(["other.dat", "selected.jsonl"]);
});

it("chooses a full checkpoint for rewritten or truncated transcripts", () => {
  const path = folder();
  const before = file("previous", "session.jsonl");
  const root = { id: "workspace", path, writable: true, transcript: true, files: [before.path] };
  const selected = join(path, before.path);
  writeFileSync(selected, "previous with an appended turn");
  truncateSync(selected, ENGINE_FILE_LIMIT + 1);
  const [grown] = engineInventory([root]);
  expect(matchingTranscriptPrefix(root, grown, before)).toEqual({ size: before.size, hash: before.hash });
  writeFileSync(selected, "rewritten");
  truncateSync(selected, ENGINE_FILE_LIMIT + 1);
  expect(matchingTranscriptPrefix(root, grown, before)).toBeUndefined();
  truncateSync(selected, 3);
  const [truncated] = engineInventory([root]);
  expect(matchingTranscriptPrefix(root, truncated, grown)).toBeUndefined();
});

it("verifies transcript prefixes, refuses concurrent changes, and cleans up interrupted suffixes", () => {
  const path = folder();
  const root = { id: "workspace", path, writable: true, transcript: true, files: ["result.jsonl"] };
  const before = file("prefix", "result.jsonl");
  writeFileSync(join(path, before.path), "prefix");
  const receiver = new EngineFileReceiver([root], [before]);
  receiver.begin(file("prefixsuffix", "result.jsonl"), before);
  receiver.chunk(Buffer.from("suf"));
  receiver.close();
  expect(readFileSync(join(path, before.path), "utf8")).toBe("prefix");
  receiver.begin(file("prefixsuffix", "result.jsonl"), before);
  receiver.chunk(Buffer.from("suffix"));
  writeFileSync(join(path, before.path), "newer");
  expect(() => receiver.end()).toThrow("changed while");
  expect(readFileSync(join(path, before.path), "utf8")).toBe("newer");
  expect(() => receiver.begin(file("prefixsuffix", "result.jsonl"), before)).toThrow();
  expect(readdirSync(path)).toEqual(["result.jsonl"]);
});

it("rejects traversal, read-only files and symlink escapes", () => {
  const path = folder();
  const root = { id: "workspace", path, writable: true };
  const receiver = new EngineFileReceiver([root, { id: "input", path, writable: false }]);
  for (const name of ["../outside", "/outside", "x/../outside", "x//y", "."]) expect(() => engineFilePath(root, name)).toThrow();
  symlinkSync(folder(), join(path, "escape"));
  expect(() => receiver.begin(file("bad", "escape/result.txt"))).toThrow("symbolic links");
  expect(() => receiver.begin({ ...file("bad"), root: "input" })).toThrow("writable selection");
  expect(() => receiver.begin({ ...file("bad"), root: "unknown" })).toThrow("writable selection");
});

it("does not expose corrupt or incomplete files and removes its staging file", () => {
  const path = folder();
  const roots = [{ id: "workspace", path, writable: true }];
  const receiver = new EngineFileReceiver(roots);
  receiver.begin(file("good")); receiver.chunk(Buffer.from("bad!"));
  expect(() => receiver.end()).toThrow("did not match");
  expect(existsSync(join(path, "result.txt"))).toBe(false);
  receiver.begin(file("good")); receiver.chunk(Buffer.from("go")); receiver.close();
  expect(engineInventory(roots)).toEqual([]);
});

it("leaves packages and build output on the computer and restricts selected session files", () => {
  const path = folder();
  for (const dir of ["node_modules", "build"]) { mkdirSync(join(path, dir)); writeFileSync(join(path, dir, "large"), "excluded"); }
  writeFileSync(join(path, "own.jsonl"), "own"); writeFileSync(join(path, "other.jsonl"), "other");
  const root = { id: "workspace", path, writable: true, files: ["own.jsonl"] };
  expect(engineInventory([root]).map(file => file.path)).toEqual(["own.jsonl"]);
  expect(() => new EngineFileReceiver([root]).begin(file("bad", "other.jsonl"))).toThrow("writable selection");
  expect(engineInventory([{ ...root, files: undefined }]).map(file => file.path).sort()).toEqual(["other.jsonl", "own.jsonl"]);
});

it("lists a bounded folder without large files, build output, links, excluded paths, or more than its total", () => {
  const path = folder();
  mkdirSync(join(path, "memory"), { recursive: true });
  mkdirSync(join(path, "node_modules", "pkg"), { recursive: true });
  mkdirSync(join(path, "dist"), { recursive: true });
  mkdirSync(join(path, "projects", "site"), { recursive: true });
  writeFileSync(join(path, "MEMORY.md"), "# Memory");
  writeFileSync(join(path, "memory", "topic.md"), "topic");
  writeFileSync(join(path, "big.bin"), Buffer.alloc(2048));
  writeFileSync(join(path, "node_modules", "pkg", "index.js"), "x");
  writeFileSync(join(path, "dist", "out.js"), "x");
  writeFileSync(join(path, "projects", "site", "page.html"), "x");
  writeFileSync(join(path, "projects", "notes.md"), "x");
  symlinkSync("/etc/hosts", join(path, "hosts"));
  const root = { id: "bot", path, writable: false, bounded: { fileBytes: 1024, totalBytes: 1024 * 1024, exclude: ["projects/site"] } };
  expect(engineInventory([root]).map((entry) => entry.path).sort()).toEqual(["MEMORY.md", "memory/topic.md", "projects/notes.md"]);
  const tight = engineInventory([{ ...root, bounded: { ...root.bounded, totalBytes: 9 } }]);
  expect(tight.reduce((total, entry) => total + entry.size, 0)).toBeLessThanOrEqual(9);
  expect(tight.length).toBeGreaterThan(0);
  expect(() => engineInventory([{ id: "workspace", path, writable: true }])).toThrow();
});

it("excludes generated paths in walking and explicit root.files while retaining state, cache and results", () => {
  const path = folder();
  const generated = [".open-next/assets/a", "nested/.open-next/a", "nested/.wrangler/tmp/dev/a", "nested/.next/a", "dist/a"];
  const kept = ["nested/.wrangler/state/db", "nested/.wrangler/cache/db", "src/a", "results/check.txt", ".git/HEAD"];
  for (const name of [...generated, ...kept]) { mkdirSync(join(path, name, ".."), { recursive: true }); writeFileSync(join(path, name), "x"); }
  const root = { id: "workspace", path, writable: true };
  expect(engineInventory([root]).filter(f => !f.directory).map(f => f.path).sort()).toEqual([...kept].sort());
  expect(engineInventory([{ ...root, files: [...generated, ...kept] }]).map(f => f.path).sort()).toEqual([...kept].sort());
  expect(() => engineInventory([{ ...root, files: [".open-next/../escape"] }])).toThrow("Invalid engine file path");
});

it("preserves empty working directories and leaves concurrently added entries intact", () => {
  const home = { id: "workspace", path: folder(), writable: true, streamedTree: true };
  const guest = { ...home, path: folder() };
  mkdirSync(join(home.path, "..local", "empty"), { recursive: true });
  const records = engineInventory([home]);
  expect(records.map(f => [f.path, f.directory])).toEqual([["..local", true], ["..local/empty", true]]);
  const receiver = new EngineFileReceiver([guest]);
  for (const entry of records) { receiver.begin(entry); receiver.end(); }
  expect(engineInventory([guest])).toEqual(records);
  writeFileSync(join(guest.path, "..local", "empty", "new"), "guest");
  expect(() => receiver.remove(records[1])).toThrow();
  expect(readFileSync(join(guest.path, "..local", "empty", "new"), "utf8")).toBe("guest");
  unlinkSync(join(guest.path, "..local", "empty", "new"));
  for (const entry of records.reverse()) receiver.remove(entry);
  expect(readdirSync(guest.path)).toEqual([]);
});

it("preserves a concurrent file to link replacement even with identical bytes and permissions", () => {
  const root = { id: "workspace", path: folder(), writable: true, streamedTree: true };
  const name = join(root.path, "result.txt");
  writeFileSync(name, "target"); chmodSync(name, 0o777);
  const [before] = engineInventory([root]);
  const receiver = new EngineFileReceiver([root], [before]);
  receiver.begin(file("updated")); receiver.chunk(Buffer.from("updated"));
  unlinkSync(name); symlinkSync("target", name);
  expect(() => receiver.end()).toThrow("changed while");
  expect(() => receiver.remove(before)).toThrow("newer home copy");
  expect(engineInventory([root]).find(f => f.path === "result.txt")?.link).toBe("target");
});

it("keeps a working folder file on the cloud computer when the home's work space cannot hold it", () => {
  const path = folder();
  const sessions = folder();
  const refused: string[] = [];
  let left: number | null = 4;
  useHomeWorkRoom({ left: () => left, refused: line => refused.push(line) });
  const receiver = new EngineFileReceiver([{ id: "workspace", path, writable: true, streamedTree: true }, { id: "providerSessions", path: sessions, writable: true, streamedTree: true }]);
  const message = "the home's disk is nearly full: this file needs 1 KB and the home's work space has 1 KB left, so it stayed on the cloud computer. Free space in Storage, then run the turn again.";
  expect(() => receiver.begin(file("too large"))).toThrow(message);
  expect(() => receiver.begin(file("also too large", "second.txt"))).toThrow(message);
  expect(readdirSync(path)).toEqual([]);
  expect(refused).toEqual([`a working folder checkpoint from the cloud computer: ${message}`]);
  receiver.begin(file("fit")); receiver.chunk(Buffer.from("fit")); receiver.end();
  expect(readFileSync(join(path, "result.txt"), "utf8")).toBe("fit");
  receiver.begin({ ...file("engine session record", "session.jsonl"), root: "providerSessions" }); receiver.chunk(Buffer.from("engine session record")); receiver.end();
  expect(readFileSync(join(sessions, "session.jsonl"), "utf8")).toBe("engine session record");
  receiver.begin({ root: "workspace", path: "made", size: 0, mode: 0o700, hash: createHash("sha256").digest("hex"), directory: true }); receiver.end();
  receiver.resetBudget();
  expect(() => receiver.begin(file("too large again"))).toThrow("stayed on the cloud computer");
  expect(refused).toHaveLength(2);
  left = null;
  receiver.begin(file("no reading")); receiver.chunk(Buffer.from("no reading")); receiver.end();
  expect(readFileSync(join(path, "result.txt"), "utf8")).toBe("no reading");
  expect(homeWorkRefusal(0)).toBeNull();
});

it("stops a large working folder file part way once the home's work space runs out, and leaves nothing behind", () => {
  const path = folder();
  let left = 64 * ENGINE_WINDOW_BYTES;
  useHomeWorkRoom({ left: () => left, refused: () => {} });
  const receiver = new EngineFileReceiver([{ id: "workspace", path, writable: true }]);
  const window = Buffer.alloc(ENGINE_WINDOW_BYTES, 1);
  const body = Buffer.concat([window, window, window]);
  receiver.begin({ root: "workspace", path: "large.bin", size: body.length, mode: 0o600, hash: createHash("sha256").update(body).digest("hex") });
  receiver.chunk(window);
  left = ENGINE_WINDOW_BYTES;
  expect(() => receiver.chunk(window)).toThrow("this file needs 2 MB and the home's work space has 1 MB left");
  receiver.close();
  expect(readdirSync(path)).toEqual([]);
  left = 64 * ENGINE_WINDOW_BYTES;
  receiver.begin({ root: "workspace", path: "large.bin", size: body.length, mode: 0o600, hash: createHash("sha256").update(body).digest("hex") });
  for (let at = 0; at < 3; at++) receiver.chunk(window);
  receiver.end();
  expect(readFileSync(join(path, "large.bin")).equals(body)).toBe(true);
});

it("leaves a working folder that lives on a computer's mount to that computer's disk, while the home's own folders are still checked", () => {
  const mounted = folder();
  const local = folder();
  const asked: string[] = [];
  useHomeWorkRoom({ left: () => 0, refused: () => {}, elsewhere: (path) => { asked.push(path); return path.startsWith(`${mounted}/`); } });
  const onMount = new EngineFileReceiver([{ id: "workspace", path: mounted, writable: true }]);
  onMount.begin(file("made on the computer")); onMount.chunk(Buffer.from("made on the computer")); onMount.end();
  expect(readFileSync(join(mounted, "result.txt"), "utf8")).toBe("made on the computer");
  expect(asked).toContain(join(mounted, "result.txt"));
  const onHome = new EngineFileReceiver([{ id: "workspace", path: local, writable: true }]);
  expect(() => onHome.begin(file("made on the home"))).toThrow("stayed on the cloud computer");
  expect(readdirSync(local)).toEqual([]);
  expect(homeWorkRefusal(1, join(mounted, "any"))).toBeNull();
  expect(homeWorkRefusal(1, join(local, "any"))).toContain("the home's disk is nearly full");
});

it("brings back an edit to a working folder file the home already holds by what the edit adds, not by the whole file", () => {
  const path = folder();
  const refused: string[] = [];
  let left: number | null = null;
  useHomeWorkRoom({ left: () => left, refused: line => refused.push(line) });
  const receiver = new EngineFileReceiver([{ id: "workspace", path, writable: true, streamedTree: true }]);
  const window = Buffer.alloc(ENGINE_WINDOW_BYTES, 1);
  const send = (body: Buffer) => {
    receiver.begin({ root: "workspace", path: "large.bin", size: body.length, mode: 0o600, hash: createHash("sha256").update(body).digest("hex") });
    for (let at = 0; at < body.length; at += ENGINE_WINDOW_BYTES) receiver.chunk(body.subarray(at, at + ENGINE_WINDOW_BYTES));
    receiver.end();
  };
  const first = Buffer.concat([window, window, window]);
  send(first);
  left = 16;
  const edited = Buffer.concat([first, Buffer.from("one more line\n")]);
  send(edited);
  expect(readFileSync(join(path, "large.bin")).equals(edited)).toBe(true);
  expect(refused).toEqual([]);
  const grown = Buffer.concat([edited, Buffer.alloc(64, 2)]);
  expect(() => receiver.begin({ root: "workspace", path: "large.bin", size: grown.length, mode: 0o600, hash: createHash("sha256").update(grown).digest("hex") })).toThrow("stayed on the cloud computer");
  expect(readFileSync(join(path, "large.bin")).equals(edited)).toBe(true);
  expect(refused).toHaveLength(1);
});

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
function drive<T>(work: Generator<void, T>, between: () => void): T {
  let step = work.next();
  while (!step.done) { between(); step = work.next(); }
  return step.value;
}

it("takes a log the engine is still writing as the whole lines it held when the read began", () => {
  const path = folder();
  const root = { id: "sessions", path, writable: true };
  const rows = Array.from({ length: 4000 }, (_, n) => `${JSON.stringify({ n, pad: "x".repeat(500) })}\n`).join("");
  writeFileSync(join(path, "s.jsonl"), `${rows}{"half":`);
  let appended = false;
  const snapshot = drive(fileSnapshotWork(root, "s.jsonl"), () => { if (!appended) appendFileSync(join(path, "s.jsonl"), `"written"}\n{"next":1}\n`); appended = true; });
  expect(appended).toBe(true);
  expect(snapshot).toEqual({ size: Buffer.byteLength(rows), hash: sha(rows) });
  writeFileSync(join(path, "quiet.jsonl"), `${rows}{"no newline at the end":true}`);
  expect(drive(fileSnapshotWork(root, "quiet.jsonl"), () => {})).toEqual({ size: Buffer.byteLength(rows) + 30, hash: sha(`${rows}{"no newline at the end":true}`) });
});

it("reads a file rewritten during every read as still changing: an inventory for a save leaves it out, a strict one names it", () => {
  const path = folder();
  const root = { id: "workspace", path, writable: true };
  writeFileSync(join(path, "steady.txt"), "steady");
  let round = 0;
  const rewrite = () => writeFileSync(join(path, "notes.md"), `${"draft ".repeat(300_000)}${++round}`);
  rewrite();
  expect(drive(fileSnapshotWork(root, "notes.md"), rewrite)).toBe("changing");
  const changing: string[] = [];
  const saved = drive(inventoryWork([root], file => changing.push(`${file.root}/${file.path}`)), rewrite);
  expect(changing).toEqual(["workspace/notes.md"]);
  expect(saved.map(file => file.path)).toEqual(["steady.txt"]);
  expect(() => drive(inventoryWork([root]), rewrite)).toThrow("Engine file changed during transfer: notes.md");
  expect(drive(inventoryWork([root]), () => {}).map(file => file.path).sort()).toEqual(["notes.md", "steady.txt"]);
});

it("records the size it hashed, so a log that grows while it is read arrives on the home as the lines it held", () => {
  const path = folder();
  const home = folder();
  const root = { id: "sessions", path, writable: true };
  writeFileSync(join(path, "s.jsonl"), `${"{}\n".repeat(400_000)}`);
  let pauses = 0;
  const [listed] = drive(inventoryWork([root]), () => { if (++pauses === 2) appendFileSync(join(path, "s.jsonl"), '{"grew":true}\n'); });
  expect(pauses).toBeGreaterThan(2);
  const receiver = new EngineFileReceiver([{ id: "sessions", path: home, writable: true }]);
  receiver.begin(listed!);
  const bytes = readFileSync(join(path, "s.jsonl")).subarray(0, listed!.size);
  receiver.chunk(bytes);
  receiver.end();
  expect(readFileSync(join(home, "s.jsonl"))).toEqual(bytes);
  expect(listed!.size).toBe(1_200_000);
});
