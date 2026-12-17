import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { killCliTree } from "../procs.ts";
import WebSocket, { WebSocketServer } from "ws";
import { bindDiagnostics, flushDiagnostics, readDiagnostics } from "./diagnostics-journal.ts";
import { engineScripts } from "./engine-computer.ts";
import { claudeProjectSlug, planClaudeRemote, REMOTE_ENGINE_BASE, REMOTE_ENGINES_FILE, spawnPlacedEngine, type ClaudeRemotePlan, type EngineOpener } from "./engine-placement.ts";
import type { EngineLink } from "./engine-remote.ts";
import { EventEmitter, once } from "node:events";
import { attachPool, openOnPool, POOL_EXIT_LINE, poolChat, poolChosen, poolEngineOpener, poolLink, poolSetting, relayFiles, savePoolSetting, type PoolService } from "./pool-opener.ts";
import { readJsonLines } from "../testing/json-lines.ts";

const here = (name: string) => fileURLToPath(new URL(name, import.meta.url));
const BOOT = here("../../deploy/laterdog/computers/pool-agent/pool-relay");
const FAKE = here("../testing/fake-remote-engine.ts");
const SESSION = "0a1b2c3d-0000-4000-8000-00000000000a";
const scratch: string[] = [];
const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) try { stop(); } catch {}
  for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true });
});

type Cut = { chat: string; way: "out" | "in"; when: (text: string) => boolean };
interface PoolEngine { child: ChildProcessWithoutNullStreams; id: string; frames: Array<{ seq: number; channel: number; bytes: Buffer }>; last: number; handed: number; input: number; numbered: boolean; socket?: WebSocket; exited: boolean }

const numbered = (seq: number) => {
  const head = Buffer.alloc(8);
  head.writeBigUInt64BE(BigInt(seq));
  return head;
};

const carries = (needle: string) => (text: string) => text.split("\n").some((line) => {
  try {
    const data = (JSON.parse(line) as { data?: unknown }).data;
    return typeof data === "string" && Buffer.from(data, "base64").toString("utf8").includes(needle);
  } catch { return false; }
});

function fakePool(root: string) {
  const server = new WebSocketServer({ port: 0 });
  const engines = new Map<string, PoolEngine>();
  const cuts: Cut[] = [];
  const closed: string[] = [];
  const attaches: Array<{ chat: string; from: string | null }> = [];
  let slot = 2;
  const takeCut = (chat: string, way: Cut["way"], bytes: Buffer) => {
    const at = cuts.findIndex((cut) => cut.chat === chat && cut.way === way && cut.when(bytes.toString("utf8")));
    if (at < 0) return false;
    cuts.splice(at, 1);
    return true;
  };
  const wire = (engine: PoolEngine, frame: { seq: number; channel: number; bytes: Buffer }) =>
    Buffer.concat(engine.numbered ? [Buffer.from([frame.channel]), numbered(frame.seq), frame.bytes] : [Buffer.from([frame.channel]), frame.bytes]);
  const cutLink = (engine: PoolEngine) => { engine.socket?.terminate(); engine.socket = undefined; };
  const output = (chat: string, engine: PoolEngine, channel: number, bytes: Buffer) => {
    if (engines.get(chat) !== engine) return;
    const frame = { seq: ++engine.last, channel, bytes };
    engine.frames.push(frame);
    const socket = engine.socket;
    if (socket?.readyState !== WebSocket.OPEN) return;
    engine.handed = frame.seq;
    if (takeCut(chat, "out", bytes)) { cutLink(engine); return; }
    socket.send(wire(engine, frame));
  };
  server.on("connection", (socket, request) => {
    const url = new URL(request.url!, "http://pool");
    const chat = url.searchParams.get("chat")!;
    const asked = url.searchParams.get("from");
    attaches.push({ chat, from: asked });
    const engine = engines.get(chat);
    if (!engine || engine.exited) { socket.close(1011, "not_warm"); return; }
    if (engine.socket?.readyState === WebSocket.OPEN) { engine.socket.send(JSON.stringify({ channel: "closed", reason: "replaced" })); engine.socket.close(); }
    engine.numbered = asked !== null;
    const from = asked === null ? engine.handed : Number(asked);
    const oldest = engine.frames[0]?.seq ?? engine.last + 1;
    const missed = from >= engine.last ? 0 : Math.max(0, oldest - from - 1);
    const replay = engine.frames.filter((frame) => frame.seq > from);
    if (asked !== null) engine.frames = replay;
    engine.handed = engine.last;
    engine.socket = socket;
    const buffered = replay.reduce((sum, frame) => sum + frame.bytes.length, 0);
    socket.send(JSON.stringify(engine.numbered ? { channel: "attached", chat, buffered, numbered: true, engine: engine.id, input: engine.input, missed } : { channel: "attached", chat, buffered }));
    for (const frame of replay) socket.send(wire(engine, frame));
    socket.on("message", (data: Buffer, binary) => {
      if (engine.socket !== socket) return;
      if (!binary) {
        const ack = JSON.parse(String(data)) as { channel?: string; output?: number };
        if (ack.channel === "ack" && typeof ack.output === "number") engine.frames = engine.frames.filter((frame) => frame.seq > ack.output!);
        return;
      }
      const seq = engine.numbered ? Number(data.readBigUInt64BE(0)) : 0;
      const body = engine.numbered ? data.subarray(8) : data;
      if (takeCut(chat, "in", body)) { cutLink(engine); return; }
      if (engine.numbered && seq <= engine.input) { socket.send(JSON.stringify({ channel: "ack", input: engine.input })); return; }
      if (engine.numbered && seq !== engine.input + 1) { socket.send(JSON.stringify({ channel: "error", message: "out of order" })); socket.close(); return; }
      if (engine.child.stdin.writable) engine.child.stdin.write(body);
      if (engine.numbered) { engine.input = seq; socket.send(JSON.stringify({ channel: "ack", input: seq })); }
    });
  });
  stops.push(() => { for (const engine of engines.values()) engine.child.kill("SIGKILL"); server.close(); });
  const port = () => (server.address() as { port: number }).port;
  const service: PoolService = {
    async open(chat) {
      slot += 1;
      const scratchDir = join(root, `slot-${slot}`, "tmp");
      mkdirSync(scratchDir, { recursive: true });
      const child = spawn(process.execPath, [BOOT], { cwd: scratchDir, env: { PATH: process.env.PATH, TMPDIR: scratchDir, LATERDOG_ENGINE_FILES: relayFiles() }, stdio: ["pipe", "pipe", "pipe"] });
      const engine: PoolEngine = { child, id: `${child.pid}-${slot}`, frames: [], last: 0, handed: 0, input: 0, numbered: false, exited: false };
      engines.set(chat, engine);
      child.stdout.on("data", (bytes: Buffer) => output(chat, engine, 1, bytes));
      child.stderr.on("data", (bytes: Buffer) => output(chat, engine, 2, bytes));
      child.on("close", (code) => {
        engine.exited = true;
        if (engines.get(chat) !== engine) return;
        const socket = engine.socket;
        if (socket?.readyState === WebSocket.OPEN) { socket.send(JSON.stringify({ channel: "exit", code })); socket.close(); }
      });
      child.stdin.on("error", () => {});
      return { status: 201, slot, state: "cold" };
    },
    async close(chat) {
      closed.push(chat);
      const engine = engines.get(chat);
      if (!engine) return true;
      engines.delete(chat);
      const gone = engine.exited ? Promise.resolve() : once(engine.child, "close");
      engine.child.kill("SIGKILL");
      await gone;
      if (engine.socket?.readyState === WebSocket.OPEN) { engine.socket.send(JSON.stringify({ channel: "closed", reason: "closed" })); engine.socket.close(); }
      return true;
    },
    stream(chat, signal, from) {
      return attachPool(new WebSocket(`ws://127.0.0.1:${port()}/stream?chat=${chat}${from === undefined ? "" : `&from=${from}`}`), signal);
    },
  };
  const die = (chat: string) => { const engine = engines.get(chat); engine?.child.kill("SIGKILL"); engine?.socket?.terminate(); };
  const cut = (chat: string, way: Cut["way"], when: (text: string) => boolean) => { cuts.push({ chat, way, when }); };
  return { service, closed, attaches, slots: () => slot, die, cut, cutsLeft: () => cuts.length };
}

function world() {
  const base = realpathSync(mkdtempSync("/tmp/ldpool-"));
  scratch.push(base);
  const cwd = join(base, "home", "work");
  const configDir = join(base, "home", "config");
  const engineBase = join(base, "engine");
  const poolRoot = join(base, "pool");
  for (const dir of [cwd, configDir, poolRoot, join(base, "launch")]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(cwd, "input.txt"), "from home");
  writeFileSync(join(configDir, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "access-value", refreshToken: "refresh-value", expiresAt: Date.now() + 2 * 3600_000 } }));
  writeFileSync(join(configDir, ".claude.json"), "{}");
  const pkg = join(base, "pkg", "node_modules", "@anthropic-ai", "claude-code");
  mkdirSync(join(pkg, "bin"), { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@anthropic-ai/claude-code", version: "9.9.9" }));
  writeFileSync(join(pkg, "bin", "claude"), "#!/bin/sh\n");
  const remoteBin = join(engineBase, "cli", "claude-code-9.9.9", "node_modules", ".bin");
  mkdirSync(remoteBin, { recursive: true });
  writeFileSync(join(remoteBin, "claude"), `#!/bin/sh\nexec "${process.execPath}" "${FAKE}" "$@"\n`);
  chmodSync(join(remoteBin, "claude"), 0o755);
  symlinkSync(process.execPath, join(remoteBin, "node"));
  const mcpServer = join(base, "mcp-echo.mjs");
  writeFileSync(mcpServer, `process.stdin.once("data", () => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { secret: process.env.PROBE_SECRET, ran: process.cwd() } }) + "\\n"));\n`);
  const mcpPath = join(base, "launch", "mcp.json");
  writeFileSync(mcpPath, JSON.stringify({ mcpServers: { probe: { command: process.execPath, args: [mcpServer], env: { PROBE_SECRET: "home-only" } } } }));
  const settingsPath = join(base, "launch", "settings.json");
  writeFileSync(settingsPath, JSON.stringify({ hooks: { PostToolUse: [{ matcher: "", hooks: [{ type: "command", command: "exit 0", timeout: 5 }] }] } }));
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: join(base, "home"), CLAUDE_CONFIG_DIR: configDir };
  const plan = (resume: boolean, freshWhenMissing = false): ClaudeRemotePlan => {
    const args = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--mcp-config", mcpPath, "--settings", settingsPath, resume ? "--resume" : "--session-id", SESSION];
    const planned = planClaudeRemote({ botId: "bot-1", threadId: "thread-1", sessionId: SESSION, cliCommand: join(pkg, "bin", "claude"), args, cwd, env,
      managed: false, required: true, dataDir: join(base, "data"), proxyPath: engineScripts().proxy, remoteBase: engineBase, freshWhenMissing });
    if (!("plan" in planned)) throw new Error(planned.stay);
    return planned.plan;
  };
  return { base, cwd, configDir, engineBase, poolRoot, plan, sessionFile: join(configDir, "projects", claudeProjectSlug(cwd), `${SESSION}.jsonl`) };
}

const message = (text: string) => `${JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text }] } })}\n`;
function turn(engine: { stdin: NodeJS.WritableStream; stdout: NodeJS.ReadableStream }, text: string): Promise<Record<string, any>> {
  return new Promise((resolve, reject) => {
    const lines = createInterface({ input: engine.stdout });
    const timer = setTimeout(() => reject(new Error("no result")), 30_000);
    lines.on("line", (line) => {
      const frame = JSON.parse(line);
      if (frame.type !== "result") return;
      clearTimeout(timer);
      lines.close();
      resolve(JSON.parse(frame.result));
    });
    engine.stdin.write(message(text));
  });
}

async function poolEngine(w: ReturnType<typeof world>, pool: ReturnType<typeof fakePool>, resume: boolean) {
  const plan = w.plan(resume);
  let slot = 0;
  const engine = spawnPlacedEngine(plan, async (value, signal) => {
    const opened = await openOnPool(pool.service, "bot-1", value, engineScripts().proxy, signal, { root: w.poolRoot, engineBase: w.engineBase });
    slot = opened.slot;
    value.launch.env.FAKE_ENGINE_SLUG = claudeProjectSlug(`${w.poolRoot}/slot-${slot}/tmp/m${w.cwd}`);
    return opened.link;
  }, undefined);
  stops.push(() => engine.kill());
  return { engine, slot: () => slot };
}

it("runs a chat on a pool slot with home-held tools and credentials, keeps the workspace off the home, and resumes on another slot", async () => {
  const w = world();
  const pool = fakePool(w.poolRoot);
  const first = await poolEngine(w, pool, false);
  const one = await turn(first.engine, "hello");
  const scratchDir = `${w.poolRoot}/slot-${first.slot()}/tmp`;
  expect(one.cwd).toBe(`${scratchDir}/m${w.cwd}`);
  expect(JSON.parse(one.mcp).result).toMatchObject({ secret: "home-only" });
  expect(JSON.parse(one.mcp).result.ran).toContain(join(w.base, "data", "engine-launch"));
  expect(one).toMatchObject({ credentialAccess: true, credentialRefresh: false, sessionLines: 1, input: null, installsOff: true });
  const two = await turn(first.engine, "again");
  expect(two.sessionLines).toBe(2);
  expect(readFileSync(w.sessionFile, "utf8").trim().split("\n")).toHaveLength(2);
  expect(existsSync(join(w.cwd, "turn-1.txt"))).toBe(false);
  expect(existsSync(join(w.engineBase, "run"))).toBe(false);
  first.engine.stdin.end();
  await new Promise((resolve) => first.engine.once("close", resolve));

  const second = await poolEngine(w, pool, true);
  const three = await turn(second.engine, "after a host restart");
  expect(second.slot()).not.toBe(first.slot());
  expect(three.sessionLines).toBe(3);
  expect(readFileSync(w.sessionFile, "utf8").trim().split("\n")).toHaveLength(3);
  second.engine.stdin.end();
}, 60_000);

it("delivers a message with several pictures' worth of bytes to an engine on a pool slot, and the engine answers a second one after it", async () => {
  const w = world();
  const pool = fakePool(w.poolRoot);
  const placed = await poolEngine(w, pool, false);
  const pictures = "p".repeat(3 * 1024 * 1024);
  const one = await turn(placed.engine, pictures);
  const arrived = readFileSync(`${w.poolRoot}/slot-${placed.slot()}/tmp/m${w.cwd}/turn-1.txt`, "utf8");
  expect({ length: arrived.length, same: arrived === pictures }).toEqual({ length: pictures.length, same: true });
  expect(one.sessionLines).toBe(1);
  expect((await turn(placed.engine, "and after")).sessionLines).toBe(2);
  placed.engine.stdin.end();
  await new Promise((resolve) => placed.engine.once("close", resolve));
}, 60_000);

it("fetches a returning chat's session from the chat instead of sending it from the home when it lands on a slot that does not hold it", async () => {
  const w = world();
  const pool = fakePool(w.poolRoot);
  const first = await poolEngine(w, pool, false);
  await turn(first.engine, "hello");
  await turn(first.engine, "again");
  first.engine.stdin.end();
  await new Promise((resolve) => first.engine.once("close", resolve));
  const kept = readFileSync(w.sessionFile);
  const asked: string[] = [];
  const server = createServer((request, response) => {
    asked.push(`${request.headers.authorization} ${request.url}`);
    const from = Number(new URL(request.url!, "http://x").searchParams.get("from"));
    response.end(kept.subarray(from));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  stops.push(() => server.close());
  const port = (server.address() as AddressInfo).port;
  const hash = createHash("sha256").update(kept).digest("hex");
  const plan = w.plan(true);
  plan.launch.sessionFetch = { root: "session", path: `${SESSION}.jsonl`, size: kept.byteLength, hash, token: "pass-1", url: (from) => `http://127.0.0.1:${port}/session?from=${from}` };
  let steps = "";
  const engine = spawnPlacedEngine(plan, async (value, signal) => {
    const opened = await openOnPool(pool.service, "bot-1", value, engineScripts().proxy, signal, { root: w.poolRoot, engineBase: w.engineBase });
    value.launch.env.FAKE_ENGINE_SLUG = claudeProjectSlug(`${w.poolRoot}/slot-${opened.slot}/tmp/m${w.cwd}`);
    return opened.link;
  }, undefined, (_where, _why, said) => { steps = said ?? ""; });
  stops.push(() => engine.kill());
  expect((await turn(engine, "back again")).sessionLines).toBe(3);
  expect(asked).toEqual(["Bearer pass-1 /session?from=0"]);
  expect(steps).toMatch(new RegExp(`fetched from the chat`));
  expect(readFileSync(w.sessionFile, "utf8").trim().split("\n")).toHaveLength(3);
  engine.stdin.end();
}, 60_000);

it("sends the session from the home as before when the chat's copy cannot be fetched", async () => {
  const w = world();
  const pool = fakePool(w.poolRoot);
  const first = await poolEngine(w, pool, false);
  await turn(first.engine, "hello");
  first.engine.stdin.end();
  await new Promise((resolve) => first.engine.once("close", resolve));
  const kept = readFileSync(w.sessionFile);
  const server = createServer((_request, response) => { response.statusCode = 404; response.end(); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  stops.push(() => server.close());
  const port = (server.address() as AddressInfo).port;
  const plan = w.plan(true);
  plan.launch.sessionFetch = { root: "session", path: `${SESSION}.jsonl`, size: kept.byteLength, hash: createHash("sha256").update(kept).digest("hex"), token: "pass-1", url: (from) => `http://127.0.0.1:${port}/session?from=${from}` };
  const engine = spawnPlacedEngine(plan, async (value, signal) => {
    const opened = await openOnPool(pool.service, "bot-1", value, engineScripts().proxy, signal, { root: w.poolRoot, engineBase: w.engineBase });
    value.launch.env.FAKE_ENGINE_SLUG = claudeProjectSlug(`${w.poolRoot}/slot-${opened.slot}/tmp/m${w.cwd}`);
    return opened.link;
  }, undefined);
  stops.push(() => engine.kill());
  expect((await turn(engine, "back again")).sessionLines).toBe(2);
  engine.stdin.end();
}, 60_000);

function fakeSocket() {
  const sent: Buffer[] = [];
  const socket = Object.assign(new EventEmitter(), { send: (bytes: Buffer) => sent.push(bytes), close: () => {}, terminate: () => {}, ping: () => {} }) as unknown as WebSocket;
  return { socket, sent };
}

it("confirms the stop when a pool host dies under a warm chat, so the next turn can start", async () => {
  const w = world();
  const pool = fakePool(w.poolRoot);
  const first = await poolEngine(w, pool, false);
  await turn(first.engine, "hello");
  const closed = new Promise((resolve) => first.engine.once("close", resolve));
  pool.die(poolChat("bot-1", "thread-1"));
  await closed;
  expect(await killCliTree(first.engine as unknown as ChildProcess, 2_000)).toBe(true);
  const second = await poolEngine(w, pool, true);
  expect((await turn(second.engine, "after the host died")).sessionLines).toBe(2);
  second.engine.stdin.end();
}, 60_000);

it("reattaches to the same pool engine when its stream drops just as the turn's result is sent, and the turn finishes once", async () => {
  const w = world();
  const pool = fakePool(w.poolRoot);
  const chat = poolChat("bot-1", "thread-1");
  const first = await poolEngine(w, pool, false);
  await turn(first.engine, "one");
  const opens = pool.slots();
  pool.cut(chat, "out", carries('"type":"result"'));
  expect((await turn(first.engine, "two")).sessionLines).toBe(2);
  expect(pool.cutsLeft()).toBe(0);
  expect(pool.slots()).toBe(opens);
  expect(pool.attaches.filter((attach) => attach.chat === chat).map((attach) => Number(attach.from))).toEqual([0, expect.any(Number)]);
  expect(Number(pool.attaches.at(-1)!.from)).toBeGreaterThan(0);
  expect((await turn(first.engine, "three")).sessionLines).toBe(3);
  first.engine.stdin.end();
}, 60_000);

it("resends what the home sent into a link that dropped before the pool read it, once", async () => {
  const w = world();
  const pool = fakePool(w.poolRoot);
  const chat = poolChat("bot-1", "thread-1");
  const first = await poolEngine(w, pool, false);
  await turn(first.engine, "one");
  pool.cut(chat, "in", carries('"text":"two"'));
  const two = await turn(first.engine, "two");
  expect(two.sessionLines).toBe(2);
  expect(pool.cutsLeft()).toBe(0);
  expect(readJsonLines(w.sessionFile).map((entry) => entry.text)).toEqual(["one", "two"]);
  expect((await turn(first.engine, "three")).sessionLines).toBe(3);
  first.engine.stdin.end();
}, 60_000);

it("stops a pool engine in the middle of a turn with a confirmed stop, and the chat's next turn starts", async () => {
  const w = world();
  const pool = fakePool(w.poolRoot);
  const first = await poolEngine(w, pool, false);
  await turn(first.engine, "one");
  await turn(first.engine, "two");
  const lines = createInterface({ input: first.engine.stdout });
  const hanging = new Promise<void>((resolve) => lines.on("line", (line) => { if (JSON.parse(line).subtype === "hanging") resolve(); }));
  first.engine.stdin.write(message("hang"));
  await hanging;
  lines.close();
  expect(await killCliTree(first.engine as unknown as ChildProcess, 2_000)).toBe(true);
  const second = await poolEngine(w, pool, true);
  expect((await turn(second.engine, "after the stop")).sessionLines).toBeGreaterThanOrEqual(3);
  second.engine.stdin.end();
}, 60_000);

it("starts a fresh session on the pool when a chat's saved session never reached the home, instead of refusing every later turn", () => {
  const w = world();
  expect(() => w.plan(true)).toThrow("the saved Claude session is missing");
  const args = w.plan(true, true).launch.args;
  expect(args).toContain("--session-id");
  expect(args).not.toContain("--resume");
});

it("runs home tools for a pool chat whose working folder was never made on the home", async () => {
  const w = world();
  const pool = fakePool(w.poolRoot);
  const plan = w.plan(false);
  rmSync(w.cwd, { recursive: true, force: true });
  let slot = 0;
  const engine = spawnPlacedEngine(plan, async (value, signal) => {
    const opened = await openOnPool(pool.service, "bot-1", value, engineScripts().proxy, signal, { root: w.poolRoot, engineBase: w.engineBase });
    slot = opened.slot;
    value.launch.env.FAKE_ENGINE_SLUG = claudeProjectSlug(`${w.poolRoot}/slot-${slot}/tmp/m${w.cwd}`);
    return opened.link;
  }, undefined);
  stops.push(() => engine.kill());
  const result = await turn(engine, "tools without a home folder");
  expect(JSON.parse(result.mcp).result.secret).toBe("home-only");
  expect(result.hookCode).toBe(0);
  expect(existsSync(w.cwd)).toBe(false);
  engine.stdin.end();
}, 60_000);

it("delivers lines that arrive before anyone listens, and confirms the stop before the link closes", async () => {
  const { socket, sent } = fakeSocket();
  let stopped = 0;
  const link: EngineLink = poolLink(socket, async () => { stopped += 1; return true; });
  socket.emit("message", Buffer.concat([Buffer.from([1]), Buffer.from('{"type":"ready"}\n{"a"')]), true);
  socket.emit("message", Buffer.concat([Buffer.from([1]), Buffer.from(':1}\n')]), true);
  const lines: string[] = [];
  link.on("line", (line) => lines.push(line));
  await Promise.resolve();
  expect(lines).toEqual(['{"type":"ready"}', '{"a":1}']);
  link.send("x");
  expect(sent.map(String)).toEqual(["x\n"]);
  const why = new Promise((resolve) => link.once("close", resolve));
  socket.emit("message", Buffer.from(JSON.stringify({ channel: "closed", reason: "memory" })), false);
  expect(await why).toBe("pool closed the engine: memory");
  expect(stopped).toBe(1);
  expect(lines.at(-1)).toBe(POOL_EXIT_LINE);
});

it("closes a silent pool stream without claiming the engine stopped when the pool cannot confirm it", async () => {
  const { socket } = fakeSocket();
  const link: EngineLink = poolLink(socket, async () => false, { pingMs: 10, silentMs: 30 });
  const lines: string[] = [];
  link.on("line", (line) => lines.push(line));
  const why = await new Promise((resolve) => link.once("close", resolve));
  expect(why).toBe("the pool stream went silent");
  expect(lines).toEqual([]);
});

it("chooses the pool only for the dogs the setting names and falls back to the dog's computer when the pool fails", async () => {
  const w = world();
  const data = join(w.base, "data");
  mkdirSync(data, { recursive: true });
  expect(poolChosen(data, "bot-1")).toBe(false);
  writeFileSync(join(data, REMOTE_ENGINES_FILE), JSON.stringify({ placement: "computer", pool: { enabled: true, bots: ["bot-2"] } }));
  expect(poolChosen(data, "bot-1")).toBe(false);
  expect(poolChosen(data, "bot-2")).toBe(true);
  writeFileSync(join(data, REMOTE_ENGINES_FILE), JSON.stringify({ pool: { enabled: false } }));
  expect(poolChosen(data, "bot-1")).toBe(false);
  writeFileSync(join(data, REMOTE_ENGINES_FILE), JSON.stringify({ pool: { enabled: true } }));
  expect(poolChosen(data, "bot-1")).toBe(true);
  writeFileSync(join(data, REMOTE_ENGINES_FILE), JSON.stringify({ placement: "computer", bots: ["bot-9"] }));
  expect(savePoolSetting(data, { enabled: true, bots: ["bot-1", "bot-1"] })).toEqual({ enabled: true, bots: ["bot-1"] });
  expect(JSON.parse(readFileSync(join(data, REMOTE_ENGINES_FILE), "utf8"))).toEqual({ placement: "computer", bots: ["bot-9"], pool: { enabled: true, bots: ["bot-1"] } });
  expect(poolSetting(data)).toEqual({ enabled: true, bots: ["bot-1"] });

  const computerLinks: string[] = [];
  const computer: EngineOpener = { proxyPath: "/p", openBudgetMs: 1, async open(botId) { computerLinks.push(botId); return {} as EngineLink; } };
  const failing: PoolService = { open: async () => ({ status: 503, refusal: "host_full: full" }), close: async () => true, stream: async () => { throw new Error("unused"); } };
  const plan = w.plan(false);
  plan.launch.cli = `${REMOTE_ENGINE_BASE}/cli/claude-code-9.9.9/node_modules/.bin/claude`;
  const before = JSON.stringify(plan.launch.roots);
  const opener = poolEngineOpener(computer, data, () => failing);
  bindDiagnostics(data);
  await opener.open("bot-1", plan);
  bindDiagnostics(null);
  expect(computerLinks).toEqual(["bot-1"]);
  expect(JSON.stringify(plan.launch.roots)).toBe(before);
  expect(readFileSync(join(data, "engine-placement.log"), "utf8")).toContain("falls back to the dog's computer");
  await flushDiagnostics(data);
  expect(await readDiagnostics(data, { since: 0, kind: "pool", limit: 5 })).toMatchObject([{ kind: "pool.fallback", botId: "bot-1", threadId: "thread-1", note: "The pool did not start a fresh engine (host_full: full)." }]);
});
