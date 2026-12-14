import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { commandLink, RemoteSession, type EngineLink, type RemoteLaunch } from "./engine-remote.ts";

const RELAY = fileURLToPath(new URL("./engine-relay.ts", import.meta.url));
const scratch: string[] = [];
const sessions: RemoteSession[] = [];
afterEach(() => {
  for (const session of sessions.splice(0)) session.close();
  for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true });
});

const ENGINE = `
import { appendFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const [log, notes] = process.argv.slice(2);
const say = (event) => process.stdout.write(JSON.stringify(event) + "\\n");
let writes = 0;
const write = () => {
  writes += 1;
  appendFileSync(log, JSON.stringify({ type: "progress", writes, pad: "x".repeat(4000) }) + "\\n");
  writeFileSync(notes, "draft ".repeat(40000) + writes);
};
createInterface({ input: process.stdin }).once("line", () => {
  say({ type: "result", subtype: "success", num_turns: 0, result: "", origin: { kind: "task-notification" } });
  const timer = setInterval(write, 1);
  setTimeout(() => {
    clearInterval(timer);
    write();
    say({ type: "result", subtype: "success", num_turns: 1, result: "answered after " + writes + " writes" });
    setTimeout(() => process.exit(0), 50);
  }, 1500);
});
`;

const until = async (check: () => boolean, ms = 60_000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise(done => setTimeout(done, 10));
  }
};

it("keeps a resumed engine that writes its log and notes during the save after a helper's notice, and brings every finished line home", async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "ldsettle-")));
  scratch.push(base);
  const remote = join(base, "remote");
  const sessionsDir = join(base, "home", "sessions");
  const work = join(base, "home", "work");
  mkdirSync(sessionsDir, { recursive: true });
  mkdirSync(work, { recursive: true });
  const rows = Array.from({ length: 6000 }, (_, n) => `${JSON.stringify({ type: "user", n, pad: "y".repeat(3000) })}\n`).join("");
  writeFileSync(join(sessionsDir, "s.jsonl"), rows);
  writeFileSync(join(work, "notes.md"), "first draft");
  const engine = join(base, "engine.mjs");
  writeFileSync(engine, ENGINE);
  const launch: RemoteLaunch = {
    cli: process.execPath, args: [engine, join(sessionsDir, "s.jsonl"), join(work, "notes.md")], cwd: work, env: { PATH: process.env.PATH ?? "" },
    roots: [{ id: "sessions", path: sessionsDir, writable: true, transcript: true, files: ["s.jsonl"] }, { id: "work", path: work, writable: true }],
    outputIds: ["sessions", "work"], mcp: {}, hooks: [], hookEnv: {},
    socketPath: join(base, "engine.sock"), stateFile: join(base, "state.json"), lockFile: join(base, "engine.lock"),
  };
  const session = new RemoteSession(commandLink(process.execPath, [RELAY], { ...process.env, LATERDOG_ENGINE_TEST_ROOT: remote }), launch);
  sessions.push(session);
  const results: Record<string, unknown>[] = [];
  const said: string[] = [];
  let exit: number | null | undefined;
  session.on("stdout", (bytes: Buffer) => { for (const line of bytes.toString().split("\n").filter(Boolean)) results.push(JSON.parse(line)); });
  session.on("stderr", (bytes: Buffer) => said.push(bytes.toString()));
  session.on("diagnostic", (text: string) => said.push(text));
  session.on("native-exit", (code: number | null) => { exit = code; });
  await session.start();
  session.write(Buffer.from(`${JSON.stringify({ type: "user", message: { role: "user", content: "hi" } })}\n`));
  await until(() => exit !== undefined);
  expect(said.join("")).not.toContain("engine relay stopped");
  expect(exit).toBe(0);
  expect(results.map(result => result.num_turns)).toEqual([0, 1]);
  const computerLog = readFileSync(join(remote, sessionsDir, "s.jsonl"));
  const homeLog = readFileSync(join(sessionsDir, "s.jsonl"));
  expect(createHash("sha256").update(homeLog).digest("hex")).toBe(createHash("sha256").update(computerLog).digest("hex"));
  expect(homeLog.length).toBeGreaterThan(Buffer.byteLength(rows));
  for (const line of homeLog.toString().trimEnd().split("\n")) JSON.parse(line);
  expect(readFileSync(join(work, "notes.md"), "utf8")).toBe(readFileSync(join(remote, work, "notes.md"), "utf8"));
}, 90_000);

it("drops a file whose copy the computer abandons part way, leaving the home's copy and no staging file, and still commits the save", async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "ldabort-")));
  scratch.push(base);
  const work = join(base, "work");
  mkdirSync(work);
  writeFileSync(join(work, "notes.md"), "home copy");
  const link = new EventEmitter() as EngineLink;
  const sent: Record<string, unknown>[] = [];
  const receive = (frame: unknown) => link.emit("line", JSON.stringify(frame));
  link.close = () => { link.emit("close", "closed by the test"); };
  link.send = (line) => {
    const frame = JSON.parse(line);
    sent.push(frame);
    if (frame.type === "configure") receive({ type: "reply", id: frame.id, body: { files: [] } });
    if (frame.type === "prepared") receive({ type: "reply", id: frame.id, body: { prepared: true } });
    if (frame.type === "launch") receive({ type: "reply", id: frame.id, body: { started: true } });
  };
  const session = new RemoteSession(link, {
    cli: "engine", args: [], cwd: work, env: {}, roots: [{ id: "work", path: work, writable: true }], outputIds: ["work"], requireCompleteCheckpoint: true,
    mcp: {}, hooks: [], hookEnv: {}, socketPath: join(base, "engine.sock"), stateFile: join(base, "state.json"), lockFile: join(base, "engine.lock"),
  });
  sessions.push(session);
  const lost: string[] = [];
  session.on("link-closed", (why: string) => lost.push(why));
  setImmediate(() => receive({ type: "ready" }));
  await session.start();
  const text = "computer copy that changed while it was sent";
  const file = { root: "work", path: "notes.md", size: Buffer.byteLength(text), mode: 0o600, hash: createHash("sha256").update(text).digest("hex") };
  receive({ type: "file_begin", file });
  receive({ type: "file_chunk", data: Buffer.from(text.slice(0, 10)).toString("base64") });
  receive({ type: "file_abort" });
  receive({ type: "checkpoint", id: 41 });
  await until(() => sent.some(frame => frame.type === "ack" && frame.id === 41), 10_000);
  expect(session.conflicts).toEqual([]);
  expect(lost).toEqual([]);
  expect(readFileSync(join(work, "notes.md"), "utf8")).toBe("home copy");
  expect(readdirSync(work)).toEqual(["notes.md"]);
  receive({ type: "file_begin", file });
  receive({ type: "file_chunk", data: Buffer.from(text).toString("base64") });
  receive({ type: "file_end" });
  receive({ type: "checkpoint", id: 42 });
  await until(() => sent.some(frame => frame.type === "ack" && frame.id === 42), 10_000);
  expect(readFileSync(join(work, "notes.md"), "utf8")).toBe(text);
  expect(existsSync(join(work, "notes.md"))).toBe(true);
});
