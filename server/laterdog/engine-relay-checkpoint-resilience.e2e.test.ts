import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { commandLink, RemoteSession } from "./engine-remote.ts";
import { BUSY_PREFIX, FOLDER_TIMEOUT_PREFIX } from "./folder-lock-holder.ts";
import { MID_TURN_SAVE_LEFT, SAVE_LEFT } from "./folder-still-changing.ts";

const RELAY = fileURLToPath(new URL("./engine-relay.ts", import.meta.url));
const PROXY = fileURLToPath(new URL("./engine-proxy.ts", import.meta.url));
const scratch: string[] = [];
const sessions: RemoteSession[] = [];

afterEach(async () => {
  const active = sessions.splice(0);
  await Promise.all(active.map((session) => new Promise<void>((done) => {
    const timer = setTimeout(done, 1_500);
    session.once("link-closed", () => { clearTimeout(timer); done(); });
    session.close();
  })));
  for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

const FOLDER_CLI = `
import { appendFileSync, cpSync, mkdirSync, readFileSync } from "node:fs";
const [action, path] = process.argv.slice(2);
const log = process.env.FOLDER_LOG;
for await (const _ of process.stdin) {}
mkdirSync(path, { recursive: true });
appendFileSync(log, action + "-start\\n");
const count = readFileSync(log, "utf8").split("\\n").filter(line => line === action + "-start").length;
const nth = action + ":" + count;
const mode = (process.env.FOLDER_MODES ?? "").split(",").map(s => s.split("=")).find(([k]) => k === nth)?.[1] ?? "";
if (mode === "hang") {
  appendFileSync(log, action + "-hang\\n");
  await new Promise(() => {});
}
if (mode === "enoent") {
  appendFileSync(log, action + "-enoent\\n");
  process.stderr.write("ENOENT: no such file or directory, lstat '" + path + "/node_modules/.tmp-1'\\n");
  process.exit(1);
}
if (mode === "busy") {
  appendFileSync(log, action + "-busy\\n");
  process.stderr.write(${JSON.stringify(BUSY_PREFIX)} + path + "; held by helper-native since 4:45 AM UTC (pid 233, locked, 4 min)\\n");
  process.exit(1);
}
if (mode === "broken") {
  appendFileSync(log, action + "-broken\\n");
  process.stderr.write("Working folder head disappeared\\n");
  process.exit(1);
}
if (mode === "timeout-msg") {
  appendFileSync(log, action + "-timeout-msg\\n");
  process.stderr.write(${JSON.stringify(FOLDER_TIMEOUT_PREFIX)} + " after 300 s\\n");
  process.exit(1);
}
if (action === "checkpoint") {
  cpSync(path, process.env.DURABLE, { recursive: true });
}
appendFileSync(log, action + "-end\\n");
process.stdout.write(JSON.stringify({ revision: "r" + count, manifest: "m", changed: action === "checkpoint" }) + "\\n");
`;

const MCP_SERVER = `
const rl = require("node:readline").createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const req = JSON.parse(line);
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { ok: true, method: req.method } }) + "\\n");
});
`;

const ENGINE = `
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const rl = require("node:readline");
const [proxyScript, transcriptPath] = process.argv.slice(2);
const mcp = spawn(process.execPath, [proxyScript, "mcp", process.env.LATERDOG_ENGINE_SOCKET, "agents"], { stdio: ["pipe", "pipe", "pipe"] });
const mcpLines = rl.createInterface({ input: mcp.stdout });
let mcpClosed = false;
mcp.on("close", () => { mcpClosed = true; });
let nextId = 0;
const pending = new Map();
mcpLines.on("line", (line) => {
  const msg = JSON.parse(line);
  pending.get(msg.id)?.(msg);
  pending.delete(msg.id);
});
const callTool = () => new Promise((resolve, reject) => {
  const id = ++nextId;
  const onClose = () => reject(new Error("Transport closed"));
  mcp.once("close", onClose);
  pending.set(id, (msg) => { mcp.off("close", onClose); resolve(msg); });
  mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "run_on_computer" } }) + "\\n");
});
rl.createInterface({ input: process.stdin }).on("line", async (raw) => {
  const req = JSON.parse(raw);
  fs.writeFileSync("work-" + req.turn + ".txt", "content " + req.turn);
  fs.appendFileSync(transcriptPath, JSON.stringify({ turn: req.turn }) + "\\n");
  if (req.callTool) {
    try {
      const answer = await callTool();
      console.log(JSON.stringify({ method: "turn/completed", turn: req.turn, toolOk: answer.result?.ok === true, mcpClosed }));
    } catch (error) {
      console.log(JSON.stringify({ method: "turn/completed", turn: req.turn, toolError: error.message, mcpClosed }));
    }
  } else {
    console.log(JSON.stringify({ method: "turn/completed", turn: req.turn, mcpClosed }));
  }
});
`;

function fixture(folderModes: string, extraEnv: Record<string, string> = {}) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "ldmid-")));
  scratch.push(base);
  const remote = join(base, "remote");
  const work = join(base, "home", "work");
  const sessionsDir = join(base, "home", "sessions");
  mkdirSync(work, { recursive: true });
  mkdirSync(sessionsDir, { recursive: true });
  const transcript = join(sessionsDir, "rollout.jsonl");
  writeFileSync(transcript, "");
  const cli = join(base, "folder-cli.mjs");
  const mcp = join(base, "mcp-server.cjs");
  const engineFile = join(base, "engine.cjs");
  writeFileSync(cli, FOLDER_CLI);
  writeFileSync(mcp, MCP_SERVER);
  writeFileSync(engineFile, ENGINE);
  const log = join(base, "folder.log");
  const durable = join(base, "durable");
  const env = {
    ...process.env,
    LATERDOG_ENGINE_TEST_ROOT: remote,
    LATERDOG_ENGINE_FOLDER_TEST_CLI: cli,
    FOLDER_LOG: log,
    DURABLE: durable,
    FOLDER_MODES: folderModes,
    ...extraEnv,
  };
  const session = new RemoteSession(commandLink(process.execPath, [RELAY], env), {
    cli: process.execPath,
    args: [engineFile, PROXY, transcript],
    cwd: work,
    env: { PATH: process.env.PATH ?? "" },
    roots: [{ id: "sessions", path: sessionsDir, writable: true, transcript: true, files: ["rollout.jsonl"] }],
    outputIds: ["sessions"],
    workFolders: [{ path: work, grant: { baseUrl: "http://127.0.0.1:1/api/work-folders/v1/dog/task", guestId: "cmp_test", accessToken: "a", refreshToken: "r", expiresAt: Date.now() + 3600_000 } as never }],
    mcp: { agents: { command: process.execPath, args: [mcp] } },
    hooks: [],
    hookEnv: {},
    socketPath: join(base, "engine.sock"),
    stateFile: join(base, "state.json"),
    lockFile: join(base, "engine.lock"),
  });
  sessions.push(session);
  const events: Array<Record<string, unknown>> = [];
  const diagnostics: string[] = [];
  let closedWhy = "";
  session.on("stdout", (bytes: Buffer) => {
    for (const line of bytes.toString().split("\n").filter(Boolean)) events.push(JSON.parse(line));
  });
  session.on("diagnostic", (text: string) => diagnostics.push(text));
  session.on("link-closed", (why: string) => { closedWhy = why || "closed"; });
  const steps = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
  const sendTurn = (turn: number, callTool: boolean) => {
    session.write(Buffer.from(JSON.stringify({ method: "turn/start", turn, callTool }) + "\n"));
  };
  return { session, events, diagnostics, steps, sendTurn, transcript, durableFile: (name: string) => join(durable, name), closedWhy: () => closedWhy };
}

const until = async (check: () => boolean, ms = 20_000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
};

it("retries a transient ENOENT during a mid-turn tools/call checkpoint and keeps the MCP socket open", async () => {
  const f = fixture("checkpoint:1=enoent");
  await f.session.start();
  f.sendTurn(1, true);
  await until(() => f.events.some((event) => event.turn === 1));
  expect(f.events[0]).toMatchObject({ turn: 1, toolOk: true, mcpClosed: false });
  expect(f.closedWhy()).toBe("");
  expect(f.steps()).toContain("checkpoint-enoent");
  await until(() => existsSync(f.durableFile("work-1.txt")));
  expect(readFileSync(f.durableFile("work-1.txt"), "utf8")).toBe("content 1");
}, 60_000);

it("does not destroy the MCP socket or kill the relay when a mid-turn tools/call checkpoint fails repeatedly", async () => {
  const f = fixture("checkpoint:1=enoent,checkpoint:2=broken");
  await f.session.start();
  f.sendTurn(1, true);
  await until(() => f.events.some((event) => event.turn === 1));
  expect(f.events[0]).toMatchObject({ turn: 1, toolOk: true, mcpClosed: false });
  expect(f.closedWhy()).toBe("");
  expect(f.diagnostics.join("")).toContain(MID_TURN_SAVE_LEFT);
  await until(() => existsSync(f.durableFile("work-1.txt")));
  expect(readFileSync(f.durableFile("work-1.txt"), "utf8")).toBe("content 1");
}, 60_000);

it("bounds a hung mid-turn tools/call checkpoint and still delivers the MCP tool call", async () => {
  const f = fixture("checkpoint:1=hang", { LATERDOG_MID_TURN_CHECKPOINT_MS: "400" });
  await f.session.start();
  f.sendTurn(1, true);
  await until(() => f.events.some((event) => event.turn === 1));
  expect(f.events[0]).toMatchObject({ turn: 1, toolOk: true, mcpClosed: false });
  expect(f.closedWhy()).toBe("");
  expect(f.steps()).toContain("checkpoint-hang");
  expect(f.diagnostics.join("")).toContain(MID_TURN_SAVE_LEFT);
  await until(() => existsSync(f.durableFile("work-1.txt")));
}, 60_000);

it("keeps the relay alive and syncs the native transcript when checkpoint_request hits transient work-folder errors", async () => {
  const f = fixture("checkpoint:1=busy,checkpoint:2=enoent,checkpoint:3=timeout-msg");
  await f.session.start();
  f.sendTurn(1, false);
  await until(() => f.events.some((event) => event.turn === 1));
  await expect(f.session.checkpoint()).resolves.toEqual({ saved: true });
  await expect(f.session.checkpoint()).resolves.toEqual({ saved: true });
  expect(f.closedWhy()).toBe("");
  expect(f.diagnostics.join("")).toContain(SAVE_LEFT);
  expect(readFileSync(f.transcript, "utf8")).toContain('"turn":1');
  await expect(f.session.checkpoint()).resolves.toEqual({ saved: true });
  expect(readFileSync(f.durableFile("work-1.txt"), "utf8")).toBe("content 1");
}, 60_000);
