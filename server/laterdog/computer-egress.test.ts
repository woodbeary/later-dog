import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { connect, createServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Duplex, PassThrough } from "node:stream";
import type WebSocket from "ws";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isolatedRemoteCommand } from "../boat.ts";
import {
  ComputerEgress, EGRESS_POLICY_FILE, EGRESS_SCRIPT_DIR, egressMachineWhenUsed, egressPacScript, egressPolicy, egressRoute, ensureCommand, installCommand,
  MAX_UNSENT, tidyCommand, type EgressMachine, type EgressTally, type EgressTunnel, type MacMode, type RouteFacts,
} from "./computer-egress.ts";
import { AttachState, byteFrame, creditFrame, EGRESS_PROTOCOL, encodeFrame, Frame, FrameReader, openFrame, Route, STREAM_WINDOW, type EgressFrame } from "./egress-frames.ts";
import { directHost, egressCommand, egressProxyEnv, EGRESS_PROXY_URL, withEgressExports } from "./egress-command.ts";
import { runAttach, startDaemon, type Daemon } from "./egress-local.ts";

let dir: string;
const cleanups: Array<() => Promise<void> | void> = [];
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "computer-egress-")); });
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  rmSync(dir, { recursive: true, force: true });
});

const owner: RouteFacts = { on: true, mac: { id: "mac-1" }, macMode: "ask", ownerTurn: true, host: "shop.example.test", port: 443 };

describe("the relay as the server loads it", () => {
  it("loads under plain node, the way a home running from source starts", () => {
    const module = pathToFileURL(join(import.meta.dirname, "computer-egress.ts")).href;
    const ran = spawnSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(module)})`], { encoding: "utf8" });
    expect(ran.stderr).toBe("");
    expect(ran.status).toBe(0);
  });
});

describe("which connections leave through the Mac", () => {
  it("sends an owner's web connection through a connected Mac", () => {
    expect(egressRoute(owner)).toBe("mac");
    expect(egressRoute({ ...owner, port: 80 })).toBe("mac");
    expect(egressRoute({ ...owner, macMode: "always" })).toBe("mac");
    expect(egressRoute({ ...owner, host: "93.184.216.34" })).toBe("mac");
  });

  it.each<[string, Partial<RouteFacts>]>([
    ["the setting is off", { on: false }],
    ["no Mac is connected", { mac: null }],
    ["the Mac is set to never", { macMode: "never" }],
    ["the turn is not the owner's", { ownerTurn: false }],
    ["the port is not 80 or 443", { port: 22 }],
    ["the port is a web port lookalike", { port: 8443 }],
    ["the host is a model provider", { host: "api.anthropic.com" }],
    ["the host is later.dog", { host: "home.later.dog" }],
    ["the host is a package registry", { host: "registry.npmjs.org" }],
    ["the host is a git host", { host: "codeload.github.com" }],
    ["the host is on the home's own list", { host: "gateway.example.test", direct: ["gateway.example.test"] }],
    ["the host is a private address", { host: "10.1.2.3" }],
    ["the host is loopback", { host: "127.0.0.1" }],
    ["the host is a bracketed IPv6 link-local address", { host: "[fe80::1]" }],
    ["the host is a single label", { host: "intranet" }],
  ])("goes direct when %s", (_why, change) => {
    expect(egressRoute({ ...owner, ...change })).toBe("direct");
  });

  it("matches the direct list by domain, not by text", () => {
    expect(directHost("API.Anthropic.com.")).toBe(true);
    expect(directHost("anthropic.com")).toBe(true);
    expect(directHost("notanthropic.com")).toBe(false);
    expect(directHost("github.com")).toBe(true);
    expect(directHost("gist.github.com")).toBe(true);
  });
});

describe("what tools are pointed at", () => {
  it("gives both cases of the proxy variables, Node's switch and the direct list", () => {
    const env = egressProxyEnv(["home.example.test"]);
    expect(env).toMatchObject({
      HTTPS_PROXY: "http://127.0.0.1:18080", HTTP_PROXY: "http://127.0.0.1:18080", https_proxy: EGRESS_PROXY_URL, http_proxy: EGRESS_PROXY_URL,
      NODE_USE_ENV_PROXY: "1",
    });
    expect(env.NO_PROXY).toBe(env.no_proxy);
    for (const host of ["localhost", "127.0.0.1", "::1", ".later.dog", ".anthropic.com", ".openai.com", "home.example.test"]) {
      expect(env.NO_PROXY.split(",")).toContain(host);
    }
  });

  it("sets the variables only once the daemon answers", () => {
    const proxy = egressCommand("/home/dog/.laterdog-engine/egress/0123456789abcdef.js");
    expect(proxy.ready).toContain("(: </dev/tcp/127.0.0.1/18080) 2>/dev/null");
    expect(proxy.ready).toContain("setsid -f nohup node '/home/dog/.laterdog-engine/egress/0123456789abcdef.js' daemon");
    expect(proxy.env).toContain("${laterdog_egress:+HTTPS_PROXY=http://127.0.0.1:18080}");
    expect(proxy.env).toContain("${laterdog_egress:+NODE_USE_ENV_PROXY=1}");
    expect(withEgressExports("curl https://example.test", proxy)).toBe(`${proxy.ready}\n${proxy.exports}\ncurl https://example.test`);
    expect(proxy.exports).toMatch(/^if test -n "\$laterdog_egress"; then export HTTPS_PROXY='http:\/\/127\.0\.0\.1:18080' /);
  });

  it("gives the browser a PAC with a DIRECT fallback and keeps WebRTC on the proxy", () => {
    const policy = JSON.parse(egressPolicy()) as Record<string, string>;
    expect(policy.ProxyMode).toBe("pac_script");
    expect(policy.WebRtcIPHandling).toBe("disable_non_proxied_udp");
    const [, encoded] = policy.ProxyPacUrl.split(";base64,");
    expect(policy.ProxyPacUrl.startsWith("data:application/x-ns-proxy-autoconfig;base64,")).toBe(true);
    expect(Buffer.from(encoded, "base64").toString()).toBe(egressPacScript());
    expect(egressPacScript()).toContain('return "PROXY 127.0.0.1:18080; DIRECT";');
  });
});

interface Ran { command: string; timeoutMs: number }

function fakeMachine(key: string, personalBox: boolean, answer: (command: string) => number = () => 0, says: (command: string) => string = () => "") {
  const ran: Ran[] = [];
  const written: Array<{ path: string; bytes: Uint8Array }> = [];
  const streams: FakeStream[] = [];
  let daemonSocket = "";
  const machine: EgressMachine = {
    key, personalBox,
    box: {
      async exec(command, timeoutMs) { ran.push({ command, timeoutMs }); return { exitCode: answer(command), stdout: says(command), stderr: "" }; },
      async write(path, bytes) { written.push({ path, bytes }); },
    },
    async stream() {
      const stream = new FakeStream(daemonSocket);
      streams.push(stream);
      return stream as unknown as WebSocket;
    },
  };
  return { machine, ran, written, streams, useDaemon(path: string) { daemonSocket = path; } };
}

class FakeStream extends EventEmitter {
  readyState = 1;
  readonly sent: Array<Record<string, unknown>> = [];
  command = "";
  private input: PassThrough | null = null;
  private readonly daemonSocket: string;
  constructor(daemonSocket: string) { super(); this.daemonSocket = daemonSocket; }
  send(text: string) {
    const frame = JSON.parse(text) as { channel: string; data?: string; input?: { command: string } };
    this.sent.push(frame);
    if (frame.channel === "start") {
      this.command = frame.input?.command ?? "";
      if (!this.daemonSocket) return;
      const input = new PassThrough();
      const output = new PassThrough();
      this.input = input;
      output.on("data", (chunk: Buffer) => this.emit("message", Buffer.from(JSON.stringify({ channel: "stdout", data: chunk.toString("base64") }))));
      void runAttach({ input, output, socket: this.daemonSocket }).then(code => {
        this.emit("message", Buffer.from(JSON.stringify({ channel: "exit", code })));
        this.close();
      });
    } else if (frame.channel === "stdin" && frame.data) this.input?.write(Buffer.from(frame.data, "base64"));
    else if (frame.channel === "stop") this.input?.end();
  }
  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.input?.end();
    this.emit("close");
  }
}

interface World {
  on: boolean;
  connected: boolean;
  mode: MacMode;
  owner: boolean;
  busy?: boolean;
  live: Set<string>;
  opened: Array<{ host: string; port: number }>;
}

function egress(world: World, tunnelTarget: number | (() => Duplex | Promise<Duplex>) = 0, timing = {}, heard: { lines?: string[]; tallies?: EgressTally[] } = {}) {
  const tunnel: EgressTunnel = {
    connected: () => world.connected,
    current: () => world.connected ? { id: "mac-1", name: "Studio" } : null,
    async open(host, port) {
      world.opened.push({ host, port });
      if (typeof tunnelTarget === "function") return tunnelTarget();
      if (!tunnelTarget) return null;
      const socket = connect({ host: "127.0.0.1", port: tunnelTarget, allowHalfOpen: true });
      await new Promise(resolve => socket.once("connect", resolve));
      cleanups.push(() => { socket.destroy(); });
      return socket as Duplex;
    },
  };
  const relay = new ComputerEgress({
    tunnel,
    setting: () => ({ on: world.on }),
    macMode: () => world.mode,
    ownerTurn: () => world.owner,
    turnLive: threadId => world.live.has(threadId),
    quiet: () => !world.busy,
    script: () => Buffer.from("egress script"),
    record: join(dir, "computer-egress.json"),
    directHosts: ["home.example.test"],
    timing: { lingerMs: 40, sweepMs: 20, ensureMs: 60_000, pingMs: 60_000, routeMs: 2_000, reachMs: 400, retryMs: [10], ...timing },
    log: line => heard.lines?.push(line),
    tally: turn => heard.tallies?.push(turn),
  });
  cleanups.push(() => relay.close());
  return relay;
}

const world = (change: Partial<World> = {}): World => ({ on: true, connected: true, mode: "ask", owner: true, live: new Set(["t1"]), opened: [], ...change });

describe("making sure the daemon runs", () => {
  it("uploads the script once with a sha256 check and writes the browser policy on an own computer", async () => {
    let installed = false;
    const fake = fakeMachine("cmp_own", false, command => {
      if (command.startsWith("umask 077\nscript=") && !installed) return 43;
      if (command.includes("mv -f")) { installed = true; return 0; }
      return 0;
    });
    const relay = egress(world());
    expect(await relay.ensure(fake.machine)).toBe(true);
    const { sha, path } = relay.script();
    expect(path).toBe(`${EGRESS_SCRIPT_DIR}/${sha.slice(0, 16)}.js`);
    expect(fake.written).toHaveLength(1);
    expect(fake.written[0].path).toMatch(new RegExp(`^${EGRESS_SCRIPT_DIR}/install-[0-9a-f-]+\\.tmp$`));
    expect(Buffer.from(fake.written[0].bytes).toString()).toBe("egress script");
    const commands = fake.ran.map(run => run.command);
    expect(commands[0]).toBe(ensureCommand(path, sha));
    expect(commands.find(command => command.includes("mv -f"))).toContain(`test "$(sha256sum '${fake.written[0].path}' | cut -d' ' -f1)" = '${sha}'`);
    expect(commands.at(-1)).toBe(ensureCommand(path, sha));
    expect(commands.at(-1)).toContain(`sudo -n install -D -m 644 /dev/stdin '${EGRESS_POLICY_FILE}'`);
    expect(commands.at(-1)).toContain("setsid -f nohup node");
    expect(await relay.ensure(fake.machine)).toBe(true);
    expect(fake.ran).toHaveLength(commands.length);
    expect(JSON.parse(readFileSync(join(dir, "computer-egress.json"), "utf8"))).toEqual({ version: 1, computers: ["cmp_own"] });
  });

  it("writes the browser policy on the personal box too, where sudo is the dog itself", async () => {
    const fake = fakeMachine("cmp_box1", true);
    const relay = egress(world());
    expect(await relay.ensure(fake.machine)).toBe(true);
    expect(fake.ran).toHaveLength(1);
    expect(fake.ran[0].command).toBe(ensureCommand(relay.script().path, relay.script().sha));
    expect(fake.ran[0].command).toContain(`sudo -n install -D -m 644 /dev/stdin '${EGRESS_POLICY_FILE}'`);
    expect(fake.ran[0].command).toContain("setsid -f nohup node");
  });

  it("says once that a computer kept its browser settings, and again only after it took them in between", async () => {
    let writable = false;
    const lines: string[] = [];
    const fake = fakeMachine("cmp_box1", true, () => 0, command => command.includes(EGRESS_POLICY_FILE) && !writable ? "policy-unwritten\n" : "");
    const relay = egress(world(), 0, {}, { lines });
    for (let asked = 0; asked < 3; asked += 1) expect(await relay.ensure(fake.machine, true)).toBe(true);
    expect(lines).toEqual(["cmp_box1 kept its browser settings; only commands use the Mac"]);
    writable = true;
    await relay.ensure(fake.machine, true);
    writable = false;
    await relay.ensure(fake.machine, true);
    expect(lines).toHaveLength(2);
  });

  it("finds a running daemon by its own command line, never by the shell that asks", () => {
    const command = ensureCommand(`${EGRESS_SCRIPT_DIR}/0123456789abcdef.js`, "f".repeat(64));
    expect(command).toContain(`pgrep -u "$(id -u)" -f '^[^ ]*node [^ ]*/egress/0123456789abcdef\\.js daemon$'`);
  });

  it("lets an older daemon give up the port before starting the new one", () => {
    const lines = ensureCommand(`${EGRESS_SCRIPT_DIR}/0123456789abcdef.js`, "f".repeat(64)).split("\n");
    const stopped = lines.findIndex(line => line.includes("pkill"));
    const started = lines.findIndex(line => line.includes("setsid -f nohup node"));
    expect(stopped).toBeGreaterThan(-1);
    expect(started).toBeGreaterThan(stopped);
    expect(lines[stopped]).toContain("(: </dev/tcp/127.0.0.1/18080) 2>/dev/null || break");
  });

  it("writes shell that bash accepts", () => {
    const path = `${EGRESS_SCRIPT_DIR}/0123456789abcdef.js`;
    const proxy = egressCommand(path, ["home.example.test"]);
    for (const script of [
      ensureCommand(path, "f".repeat(64)), tidyCommand(),
      installCommand(`${EGRESS_SCRIPT_DIR}/install-1.tmp`, path, "f".repeat(64)), withEgressExports("curl -s https://shop.example.test/", proxy),
      isolatedRemoteCommand("curl -s https://shop.example.test/", proxy),
    ]) {
      const checked = spawnSync("bash", ["-n", "-c", script], { encoding: "utf8" });
      expect(checked.stderr).toBe("");
      expect(checked.status).toBe(0);
    }
  });

  it("reaches the computer only when something is run there, waking it afresh each time", async () => {
    let opened = 0;
    const fake = fakeMachine("cmp_late", false);
    const machine = egressMachineWhenUsed("cmp_late", false, async () => {
      opened += 1;
      if (opened === 1) throw new Error("still waking");
      return { box: fake.machine.box, stream: fake.machine.stream };
    });
    const relay = egress(world({ on: false }));
    expect(await relay.forTool("t1", "dog-1", machine)).toBeUndefined();
    expect(opened).toBe(0);
    await expect(machine.box.exec("true", 1_000)).rejects.toThrow("still waking");
    expect(await machine.box.exec("true", 1_000)).toMatchObject({ exitCode: 0 });
    await machine.box.write("/tmp/x", new Uint8Array([1]));
    await machine.stream();
    expect(opened).toBe(4);
    expect(fake.ran.map(run => run.command)).toEqual(["true"]);
    expect(fake.written.map(file => file.path)).toEqual(["/tmp/x"]);
    expect(fake.streams).toHaveLength(1);
  });

  it("reports a daemon that did not come up", async () => {
    const fake = fakeMachine("cmp_down", false, command => command.startsWith("umask 077\nscript=") ? 44 : 0);
    expect(await egress(world()).ensure(fake.machine)).toBe(false);
  });

  it("does nothing on a computer it never touched while the setting is off", async () => {
    const fake = fakeMachine("cmp_untouched", false);
    const relay = egress(world({ on: false }));
    expect(await relay.forTool("t1", "dog-1", fake.machine)).toBeUndefined();
    expect(await relay.forEngine("t1", "dog-1", fake.machine)).toBeNull();
    await relay.tidy(fake.machine);
    expect(fake.ran).toEqual([]);
    expect(fake.streams).toEqual([]);
  });

  it("removes the policy on a computer it set up once the setting is off, and leaves the daemon dialing direct for what still points at it", async () => {
    const state = world();
    const fake = fakeMachine("cmp_own", false);
    const box = fakeMachine("cmp_box1", true);
    const relay = egress(state);
    await relay.ensure(fake.machine);
    await relay.ensure(box.machine);
    const boxRuns = box.ran.length;
    state.on = false;
    expect(await relay.forTool("t1", "dog-1", fake.machine)).toBeUndefined();
    await relay.tidy(fake.machine);
    await relay.tidy(box.machine);
    expect(fake.ran.at(-1)?.command).toBe(tidyCommand());
    expect(tidyCommand()).toBe(`sudo -n rm -f '${EGRESS_POLICY_FILE}'`);
    expect(tidyCommand()).not.toContain("kill");
    expect(box.ran).toHaveLength(boxRuns + 1);
    expect(box.ran.at(-1)?.command).toBe(tidyCommand());
    const after = fake.ran.length;
    await relay.tidy(fake.machine);
    expect(fake.ran).toHaveLength(after);
    expect(JSON.parse(readFileSync(join(dir, "computer-egress.json"), "utf8"))).toEqual({ version: 1, computers: [] });
  });
});

async function echoServer(): Promise<number> {
  const sockets = new Set<Socket>();
  const server = createServer({ allowHalfOpen: true }, socket => {
    sockets.add(socket);
    socket.on("data", (chunk: Buffer) => socket.write(Buffer.concat([Buffer.from("echo:"), chunk])));
    socket.on("end", () => socket.end());
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>(resolve => { for (const socket of sockets) socket.destroy(); server.close(() => resolve()); }));
  return (server.address() as AddressInfo).port;
}

async function computerDaemon(): Promise<{ daemon: Daemon; socket: string }> {
  const socket = join(dir, "run", "egress.sock");
  const daemon = await startDaemon({ port: 0, socket, routeWaitMs: 3_000 });
  cleanups.push(() => daemon.close());
  return { daemon, socket };
}

async function through(port: number, host: string, text: string): Promise<string> {
  const socket = connect({ host: "127.0.0.1", port });
  cleanups.push(() => { socket.destroy(); });
  let seen = "";
  socket.on("data", chunk => { seen += chunk.toString("latin1"); });
  socket.write(`CONNECT ${host} HTTP/1.1\r\n\r\n`);
  await expect.poll(() => seen, { timeout: 4_000 }).toMatch(/\r\n\r\n/);
  if (!seen.startsWith("HTTP/1.1 200 ")) return seen;
  socket.write(text);
  await expect.poll(() => seen, { timeout: 4_000 }).toContain(text);
  return seen;
}

describe("holding the attach stream for a turn", () => {
  it("opens the stream through the newest handle once the one an engine opened with was cancelled", async () => {
    const { daemon, socket } = await computerDaemon();
    const relay = egress(world());
    const cancelled = fakeMachine("cmp_own", false);
    const opener: EgressMachine = { ...cancelled.machine, stream: async () => { throw new Error("The engine open was cancelled"); } };
    expect(await relay.forEngine("t1", "dog-1", opener)).not.toBeNull();
    const fresh = fakeMachine("cmp_own", false);
    fresh.useDaemon(socket);
    expect(await relay.forTool("t1", "dog-1", fresh.machine)).toBeDefined();
    await expect.poll(() => daemon.attached()).toBe(true);
    expect(relay.holding()).toEqual([{ key: "cmp_own", holders: 1, attached: true }]);
  });

  it("carries an owner's connection from the computer's proxy through the Mac", async () => {
    const target = await echoServer();
    const { daemon, socket } = await computerDaemon();
    const state = world();
    const relay = egress(state, target);
    const fake = fakeMachine("cmp_own", false);
    fake.useDaemon(socket);
    const proxy = await relay.forTool("t1", "dog-1", fake.machine);
    expect(proxy?.env).toContain("${laterdog_egress:+HTTPS_PROXY=http://127.0.0.1:18080}");
    await expect.poll(() => daemon.attached()).toBe(true);
    expect(fake.streams[0].command).toBe(`exec node '${relay.script().path}' attach`);
    const seen = await through(daemon.port, "shop.example.test:443", "hello");
    expect(seen).toContain("echo:hello");
    expect(state.opened).toEqual([{ host: "shop.example.test", port: 443 }]);
  });

  it("counts what a turn sent through the Mac and what it sent direct, and reports it when the turn ends", async () => {
    const target = await echoServer();
    const { daemon, socket } = await computerDaemon();
    const state = world();
    const tallies: EgressTally[] = [];
    const relay = egress(state, target, {}, { tallies });
    const fake = fakeMachine("cmp_box1", true);
    fake.useDaemon(socket);
    await relay.forTool("t1", "dog-1", fake.machine);
    await expect.poll(() => daemon.attached()).toBe(true);
    expect(await through(daemon.port, "shop.example.test:443", "one")).toContain("echo:one");
    expect(await through(daemon.port, "shop.example.test:443", "two")).toContain("echo:two");
    await through(daemon.port, "home.example.test:443", "three").catch(() => "");
    expect(tallies).toEqual([]);
    relay.endTurn("t1");
    expect(tallies).toEqual([{ threadId: "t1", botId: "dog-1", computer: "cmp_box1", mac: 2, direct: 1, rule: 1, noMac: 0, notOwner: 0, failed: 0 }]);
    relay.endTurn("t1");
    expect(tallies).toHaveLength(1);
  });

  it("reports nothing for a turn that sent nothing", async () => {
    const tallies: EgressTally[] = [];
    const relay = egress(world(), 0, {}, { tallies });
    await relay.forTool("t1", "dog-1", fakeMachine("cmp_own", false).machine);
    relay.endTurn("t1");
    expect(tallies).toEqual([]);
  });

  it("closes a connection the Mac refused instead of going direct", async () => {
    const { daemon, socket } = await computerDaemon();
    const state = world();
    const relay = egress(state, () => {
      const refused = new Duplex({ read() {}, write(_chunk, _encoding, done) { done(); } });
      refused.push(null);
      return refused;
    });
    const fake = fakeMachine("cmp_own", false);
    fake.useDaemon(socket);
    await relay.forTool("t1", "dog-1", fake.machine);
    await expect.poll(() => relay.holding()[0]?.attached).toBe(true);
    const client = connect({ host: "127.0.0.1", port: daemon.port });
    cleanups.push(() => { client.destroy(); });
    let seen = "";
    client.on("data", (chunk: Buffer) => { seen += chunk.toString("latin1"); });
    const ended = new Promise<void>(resolve => client.once("end", () => resolve()));
    client.write("CONNECT printer.example.test:443 HTTP/1.1\r\n\r\n");
    await ended;
    expect(seen).toMatch(/^HTTP\/1\.1 200 [^\r]*\r\n\r\n$/);
    expect(state.opened).toEqual([{ host: "printer.example.test", port: 443 }]);
  });

  it("lets a guest's turn go direct on the same computer", async () => {
    const target = await echoServer();
    const { daemon, socket } = await computerDaemon();
    const state = world({ owner: false });
    const relay = egress(state, target);
    const fake = fakeMachine("cmp_own", false);
    fake.useDaemon(socket);
    await relay.forTool("t1", "dog-1", fake.machine);
    await expect.poll(() => daemon.attached()).toBe(true);
    const seen = await through(daemon.port, `127.0.0.1:${target}`, "guest");
    expect(seen).toContain("echo:guest");
    expect(state.opened).toEqual([]);
  });

  it("does not open the attach stream while no Mac is connected, and opens it once one is", async () => {
    const { daemon, socket } = await computerDaemon();
    const state = world({ connected: false });
    const relay = egress(state);
    const fake = fakeMachine("cmp_own", false);
    fake.useDaemon(socket);
    expect(await relay.forTool("t1", "dog-1", fake.machine)).toBeDefined();
    expect(fake.streams).toHaveLength(0);
    state.connected = true;
    relay.refresh();
    await expect.poll(() => daemon.attached()).toBe(true);
    state.connected = false;
    relay.refresh();
    await expect.poll(() => daemon.attached()).toBe(false);
  });

  it("keeps the stream for the linger after the turn ends, and reopens it when it is cut while held", async () => {
    const { daemon, socket } = await computerDaemon();
    const state = world();
    const relay = egress(state);
    const fake = fakeMachine("cmp_own", false);
    fake.useDaemon(socket);
    await relay.forTool("t1", "dog-1", fake.machine);
    await expect.poll(() => daemon.attached()).toBe(true);
    await expect.poll(() => relay.holding()[0]?.attached).toBe(true);
    fake.streams[0].close();
    await expect.poll(() => fake.streams.length).toBe(2);
    await expect.poll(() => relay.holding()[0]?.attached).toBe(true);
    await expect.poll(() => daemon.attached()).toBe(true);
    relay.endTurn("t1");
    expect(relay.holding()).toEqual([{ key: "cmp_own", holders: 0, attached: true }]);
    await expect.poll(() => relay.holding()).toEqual([]);
    await expect.poll(() => daemon.attached()).toBe(false);
    expect(fake.streams[1].sent.some(frame => frame.channel === "stop")).toBe(true);
  });

  it("ends a turn's hold on its own once the turn is no longer running", async () => {
    const state = world();
    const relay = egress(state);
    const fake = fakeMachine("cmp_own", false);
    await relay.forTool("t1", "dog-1", fake.machine);
    expect(relay.holding()).toEqual([{ key: "cmp_own", holders: 1, attached: false }]);
    state.live.delete("t1");
    await expect.poll(() => relay.holding()).toEqual([]);
  });

  it("answers the process stream's pings", async () => {
    const relay = egress(world());
    const fake = fakeMachine("cmp_own", false);
    await relay.forTool("t1", "dog-1", fake.machine);
    await expect.poll(() => fake.streams.length).toBe(1);
    fake.streams[0].emit("message", Buffer.from(JSON.stringify({ channel: "ping" })));
    expect(fake.streams[0].sent.at(-1)).toEqual({ channel: "pong" });
  });

  it("closes every attach and lets go of every turn when the setting is turned off", async () => {
    const { daemon, socket } = await computerDaemon();
    const state = world();
    const relay = egress(state);
    const fake = fakeMachine("cmp_own", false);
    fake.useDaemon(socket);
    await relay.forTool("t1", "dog-1", fake.machine);
    await expect.poll(() => daemon.attached()).toBe(true);
    state.on = false;
    await expect.poll(() => relay.holding()).toEqual([]);
    await expect.poll(() => daemon.attached()).toBe(false);
    await expect.poll(() => fake.ran.at(-1)?.command).toBe(tidyCommand());
    const target = await echoServer();
    expect(await through(daemon.port, `127.0.0.1:${target}`, "still direct")).toContain("echo:still direct");
    expect(state.opened).toEqual([]);
  });
});

describe("engines opened on a computer", () => {
  it("get the proxy variables with their own base address left direct, and hold each later turn of their own chat", async () => {
    const state = world({ live: new Set(["t1", "t2"]) });
    const relay = egress(state);
    const fake = fakeMachine("cmp_own", false);
    const engine = await relay.forEngine("t1", "dog-1", fake.machine, { ANTHROPIC_BASE_URL: "https://gateway.example.test/v1", HOME: "/home/dog" });
    expect(engine?.env.HTTPS_PROXY).toBe(EGRESS_PROXY_URL);
    expect(engine?.env.NO_PROXY.split(",")).toContain("gateway.example.test");
    expect(relay.route("dog-1", "gateway.example.test", 443)).toBe("direct");
    const link = new EventEmitter();
    engine!.linked(link);
    relay.endTurn("t1");
    relay.turnStarted("t2");
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(relay.holding().every(place => place.holders === 0)).toBe(true);
    relay.turnStarted("t1");
    await expect.poll(() => relay.holding()[0]?.holders).toBe(1);
    relay.endTurn("t1");
    link.emit("close");
    relay.turnStarted("t1");
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(relay.holding().every(place => place.holders === 0)).toBe(true);
  });

  it("keeps each chat's engine on its own computer when one dog has engines on two", async () => {
    const state = world({ live: new Set(["chat", "task"]) });
    const relay = egress(state);
    const own = fakeMachine("cmp_own", false);
    const taskMachine = fakeMachine("cmp_task", false);
    const chat = await relay.forEngine("chat", "dog-1", own.machine);
    const task = await relay.forEngine("task", "dog-1", taskMachine.machine);
    chat!.linked(new EventEmitter());
    task!.linked(new EventEmitter());
    relay.endTurn("chat");
    relay.endTurn("task");
    relay.turnStarted("chat");
    await expect.poll(() => relay.holding().find(place => place.key === "cmp_own")?.holders).toBe(1);
    expect(relay.holding().find(place => place.key === "cmp_task")?.holders ?? 0).toBe(0);
  });
});

class ScriptedStream extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  readonly sent: Array<{ channel: string; data?: string }> = [];
  readonly toDaemon: EgressFrame[] = [];
  answers = true;
  private readonly reader = new FrameReader();
  send(text: string) {
    const frame = JSON.parse(text) as { channel: string; data?: string };
    this.sent.push(frame);
    if (frame.channel !== "stdin" || !frame.data) return;
    const frames = this.reader.push(Buffer.from(frame.data, "base64"));
    this.toDaemon.push(...frames);
    if (!this.answers) return;
    for (const each of frames) if (each.type === Frame.ping && each.id) queueMicrotask(() => this.say(encodeFrame(Frame.pong, each.id, each.payload)));
  }
  say(...frames: Buffer[]) {
    this.emit("message", Buffer.from(JSON.stringify({ channel: "stdout", data: Buffer.concat(frames).toString("base64") })));
  }
  routeOf(id: number) {
    return this.toDaemon.find(frame => frame.type === Frame.route && frame.id === id)?.payload[0];
  }
  states() {
    return this.toDaemon.filter(frame => frame.type === Frame.state).map(frame => frame.payload[0]);
  }
  closed(id: number) {
    return this.toDaemon.some(frame => frame.type === Frame.close && frame.id === id);
  }
  close() {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit("close");
  }
}

async function scriptedAttach(relay: ComputerEgress) {
  const streams: ScriptedStream[] = [];
  const machine = scriptedMachine(streams);
  const ready = relay.forTool("t1", "dog-1", machine);
  await expect.poll(() => streams.length).toBe(1);
  const stream = streams[0];
  stream.say(byteFrame(Frame.hello, 0, EGRESS_PROTOCOL));
  await ready;
  return { stream, streams, machine };
}

function scriptedMachine(streams: ScriptedStream[]): EgressMachine {
  return {
    key: "cmp_own", personalBox: false,
    box: { async exec() { return { exitCode: 0, stdout: "", stderr: "" }; }, async write() {} },
    async stream() { const stream = new ScriptedStream(); streams.push(stream); return stream as unknown as WebSocket; },
  };
}

describe("a turn that starts while the last turn's link is still open", () => {
  it("tells the computer at once that the Mac may be used again, without waiting for the next sweep", async () => {
    const state = world();
    const relay = egress(state, 0, { lingerMs: 60_000, sweepMs: 60_000 });
    const { stream, streams, machine } = await scriptedAttach(relay);
    await expect.poll(() => stream.states()).toEqual([AttachState.ask]);
    Object.assign(state, { owner: false, busy: true });
    relay.endTurn("t1");
    await expect.poll(() => stream.states()).toEqual([AttachState.ask, AttachState.direct]);
    Object.assign(state, { owner: true, busy: false });
    await relay.forTool("t1", "dog-1", machine);
    expect(stream.states()).toEqual([AttachState.ask, AttachState.direct, AttachState.ask]);
    expect(streams).toHaveLength(1);
  });
});

describe("the half minute after a turn ends", () => {
  async function ended(change: Partial<World>, after: Partial<World>) {
    const target = await echoServer();
    const { daemon, socket } = await computerDaemon();
    const state = world(change);
    const tallies: EgressTally[] = [];
    const relay = egress(state, target, { lingerMs: 700, sweepMs: 60_000 }, { tallies });
    const fake = fakeMachine("cmp_own", false);
    fake.useDaemon(socket);
    await relay.forTool("t1", "dog-1", fake.machine);
    await expect.poll(() => daemon.attached()).toBe(true);
    Object.assign(state, after);
    relay.endTurn("t1");
    relay.refresh();
    await new Promise(resolve => setTimeout(resolve, 30));
    const seen = await through(daemon.port, "shop.example.test:443", "late");
    return { seen, state, tallies, relay };
  }

  it("still sends a page the owner's turn opened through the Mac, and reports it against that turn", async () => {
    const { seen, state, tallies, relay } = await ended({}, { owner: false });
    expect(seen).toContain("echo:late");
    expect(state.opened).toEqual([{ host: "shop.example.test", port: 443 }]);
    expect(tallies).toEqual([]);
    await expect.poll(() => relay.holding(), { timeout: 3_000 }).toEqual([]);
    expect(tallies).toEqual([{ threadId: "t1", botId: "dog-1", computer: "cmp_own", mac: 1, direct: 0, noMac: 0, notOwner: 0, rule: 0, failed: 0 }]);
  });

  it("sends it from later.dog Cloud once another turn runs on that dog that is not the owner's", async () => {
    const { seen, state } = await ended({}, { owner: false, busy: true });
    expect(seen).not.toContain("echo:late");
    expect(state.opened).toEqual([]);
  });

  it("sends it from later.dog Cloud after a turn that was not the owner's", async () => {
    const { seen, state } = await ended({ owner: false }, {});
    expect(seen).not.toContain("echo:late");
    expect(state.opened).toEqual([]);
  });
});

describe("a step that needs the Mac route", () => {
  it("waits until the computer has answered that it heard the route, then runs", async () => {
    const lines: string[] = [];
    const relay = egress(world(), 0, { reachMs: 5_000 }, { lines });
    const streams: ScriptedStream[] = [];
    const machine = scriptedMachine(streams);
    let ran = false;
    const step = relay.forTool("t1", "dog-1", machine).then(() => { ran = true; });
    await expect.poll(() => streams.length).toBe(1);
    streams[0].answers = false;
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(ran).toBe(false);
    streams[0].say(byteFrame(Frame.hello, 0, EGRESS_PROTOCOL));
    await expect.poll(() => streams[0].toDaemon.filter(frame => frame.type === Frame.ping && frame.id).length).toBe(1);
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(ran).toBe(false);
    const asked = streams[0].toDaemon.find(frame => frame.type === Frame.ping && frame.id)!;
    expect(streams[0].toDaemon.findIndex(frame => frame.type === Frame.state)).toBeLessThan(streams[0].toDaemon.indexOf(asked));
    streams[0].say(encodeFrame(Frame.pong, asked.id, asked.payload));
    await step;
    expect(ran).toBe(true);
    const pings = streams[0].toDaemon.filter(frame => frame.type === Frame.ping && frame.id).length;
    await relay.forTool("t1", "dog-1", machine);
    expect(streams[0].toDaemon.filter(frame => frame.type === Frame.ping && frame.id)).toHaveLength(pings);
    expect(lines).toEqual([]);
  });

  it("runs after a bounded wait when the computer never answers, and says so once", async () => {
    const lines: string[] = [];
    const relay = egress(world(), 0, { reachMs: 80 }, { lines });
    const streams: ScriptedStream[] = [];
    const machine = scriptedMachine(streams);
    const started = Date.now();
    await relay.forTool("t1", "dog-1", machine);
    expect(Date.now() - started).toBeGreaterThanOrEqual(70);
    expect(Date.now() - started).toBeLessThan(1_500);
    await relay.forTool("t1", "dog-1", machine);
    expect(lines).toEqual(["cmp_own did not confirm the Mac route in time; its steps may leave from later.dog Cloud until it does"]);
  });

  it("does not wait for a guest's turn, a Mac that is away or the setting off", async () => {
    for (const change of [{ owner: false }, { connected: false }, { on: false }]) {
      const relay = egress(world(change), 0, { reachMs: 5_000 });
      const started = Date.now();
      await relay.forTool("t1", "dog-1", scriptedMachine([]));
      expect(Date.now() - started).toBeLessThan(1_000);
    }
  });
});

async function throughMac(stream: ScriptedStream, id: number) {
  stream.say(openFrame(id, "shop.example.test", 443));
  await expect.poll(() => stream.routeOf(id)).toBe(Route.mac);
}

describe("the end of a connection through the Mac", () => {
  it("hands the computer every byte the Mac sent before it ended, even when the computer had already finished sending", async () => {
    const mac = new Duplex({ read() {}, write(_chunk, _encoding, done) { done(); }, final(done) { done(); } });
    const relay = egress(world(), () => mac);
    const { stream } = await scriptedAttach(relay);
    await throughMac(stream, 5);
    const sentToDaemon = () => stream.toDaemon.filter(frame => frame.type === Frame.data && frame.id === 5).reduce((sum, frame) => sum + frame.payload.length, 0);
    stream.say(creditFrame(5, 1000), encodeFrame(Frame.end, 5));
    await expect.poll(() => mac.writableFinished).toBe(true);
    mac.push(Buffer.alloc(3000, 1));
    mac.push(Buffer.alloc(3000, 2));
    mac.push(null);
    await expect.poll(() => sentToDaemon()).toBe(1000);
    stream.say(creditFrame(5, 2000));
    await expect.poll(() => sentToDaemon()).toBe(3000);
    await new Promise(resolve => setImmediate(resolve));
    stream.say(creditFrame(5, 3000));
    await expect.poll(() => sentToDaemon()).toBe(6000);
    const ending = stream.toDaemon.filter(frame => frame.id === 5 && (frame.type === Frame.end || frame.type === Frame.close)).map(frame => frame.type);
    expect(ending[0]).toBe(Frame.end);
  });
});

describe("a connection the Mac lost while opening it", () => {
  it("goes direct instead of waiting on a connection that is already gone", async () => {
    const relay = egress(world(), () => {
      const lost = new Duplex({ read() {}, write(_chunk, _encoding, done) { done(); } });
      lost.on("error", () => {});
      lost.destroy(new Error("The Mac closed this connection: ECONNRESET"));
      return lost;
    });
    const { stream } = await scriptedAttach(relay);
    stream.say(openFrame(7, "shop.example.test", 443));
    await expect.poll(() => stream.routeOf(7)).toBe(Route.direct);
    expect(stream.toDaemon.some(frame => frame.type === Frame.credit && frame.id === 7)).toBe(false);
  });
});

describe("a Mac that drops while connections through it are open", () => {
  it("cuts the connection still open, lets the one the Mac had already finished hand over its last bytes, and sends new ones direct", async () => {
    const finished = new Duplex({ read() {}, write(_chunk, _encoding, done) { done(); } });
    const open = new PassThrough();
    const answers: Duplex[] = [finished, open];
    const state = world();
    const relay = egress(state, () => answers.shift()!);
    const { stream, streams } = await scriptedAttach(relay);
    await throughMac(stream, 5);
    await throughMac(stream, 6);
    const sentToDaemon = (id: number) => stream.toDaemon.filter(frame => frame.type === Frame.data && frame.id === id).reduce((sum, frame) => sum + frame.payload.length, 0);
    stream.say(creditFrame(5, 1000));
    finished.push(Buffer.alloc(3000, 1));
    finished.push(null);
    await expect.poll(() => sentToDaemon(5)).toBe(1000);
    state.connected = false;
    open.destroy(new Error("The Mac's connection to later.dog went away"));
    relay.refresh();
    stream.say(creditFrame(5, 2000));
    await expect.poll(() => sentToDaemon(5)).toBe(3000);
    await expect.poll(() => stream.toDaemon.some(frame => frame.type === Frame.end && frame.id === 5)).toBe(true);
    expect(stream.closed(6)).toBe(true);
    stream.say(openFrame(7, "shop.example.test", 443));
    await expect.poll(() => stream.routeOf(7)).toBe(Route.direct);
    expect(stream.closed(5)).toBe(false);
    expect(stream.sent.some(frame => frame.channel === "stop")).toBe(false);
    stream.say(encodeFrame(Frame.close, 5));
    await expect.poll(() => stream.sent.some(frame => frame.channel === "stop")).toBe(true);
    expect(streams).toHaveLength(1);
  });
});

describe("what a computer cannot make the home do", () => {
  it("closes a connection whose computer grants more credit than its window, instead of reading the Mac without limit", async () => {
    const mac = new PassThrough();
    const relay = egress(world(), () => mac);
    const { stream } = await scriptedAttach(relay);
    await throughMac(stream, 5);
    stream.say(creditFrame(5, STREAM_WINDOW), creditFrame(5, 1));
    await expect.poll(() => mac.destroyed).toBe(true);
    await expect.poll(() => stream.closed(5)).toBe(true);
  });

  it("lets go of a computer that stops reading, instead of holding the Mac's bytes for it", async () => {
    const mac = new PassThrough();
    const relay = egress(world(), () => mac);
    const { stream } = await scriptedAttach(relay);
    await throughMac(stream, 5);
    stream.say(creditFrame(5, STREAM_WINDOW));
    await new Promise(resolve => setImmediate(resolve));
    stream.bufferedAmount = MAX_UNSENT;
    mac.write(Buffer.alloc(1024, 1));
    await expect.poll(() => stream.sent.some(frame => frame.channel === "stop")).toBe(true);
    expect(mac.destroyed).toBe(true);
    expect(stream.toDaemon.some(frame => frame.type === Frame.data)).toBe(false);
  });
});

describe("taking the Mac away from a computer", () => {
  it.each<[string, Partial<World>]>([
    ["the Mac is set to never", { mode: "never" }],
    ["the dog's turn is no longer the owner's alone", { owner: false }],
  ])("cuts connections already going through the Mac once %s, and sends the next one direct", async (_why, change) => {
    const mac = new PassThrough();
    const state = world();
    const relay = egress(state, () => mac);
    const { stream } = await scriptedAttach(relay);
    await throughMac(stream, 5);
    Object.assign(state, change);
    relay.refresh();
    await expect.poll(() => mac.destroyed).toBe(true);
    await expect.poll(() => stream.closed(5)).toBe(true);
    stream.say(openFrame(6, "shop.example.test", 443));
    await expect.poll(() => stream.routeOf(6)).toBe(Route.direct);
  });

  it("sends a connection direct when the Mac's answer comes after the owner took the Mac away", async () => {
    const mac = new PassThrough();
    const state = world();
    let answer: (duplex: Duplex) => void = () => {};
    const relay = egress(state, () => new Promise<Duplex>(resolve => { answer = resolve; }));
    const { stream } = await scriptedAttach(relay);
    stream.say(openFrame(5, "shop.example.test", 443));
    await expect.poll(() => state.opened.length).toBe(1);
    state.mode = "never";
    answer(mac);
    await expect.poll(() => stream.routeOf(5)).toBe(Route.direct);
    expect(mac.destroyed).toBe(true);
  });

  it("holds the computer for a turn that is not the owner's without handing its commands the proxy", async () => {
    const state = world({ owner: false });
    const relay = egress(state);
    const fake = fakeMachine("cmp_own", false);
    expect(await relay.forTool("t1", "dog-1", fake.machine)).toBeUndefined();
    expect(relay.holding()).toEqual([{ key: "cmp_own", holders: 1, attached: false }]);
    state.owner = true;
    expect(await relay.forTool("t1", "dog-1", fake.machine)).toBeDefined();
  });
});
