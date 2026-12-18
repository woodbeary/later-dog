import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { isIP } from "node:net";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import type WebSocket from "ws";
import { publicAddress } from "../../electron/mac-egress.mjs";
import { writeFileAtomic } from "../atomic.ts";
import { SERVER_ROOT } from "../proxy-paths.ts";
import {
  AttachState, byteFrame, creditFrame, EGRESS_HOST, EGRESS_PORT, EGRESS_PROTOCOL, encodeFrame, Frame, FrameReader, MAX_ATTACH_STREAMS,
  MAX_DATA_BYTES, readCredit, readOpen, Route, STREAM_WINDOW, type EgressFrame,
} from "./egress-frames.ts";
import {
  bareHost, directHost, egressCommand, egressProxyEnv, EGRESS_LISTENING, EGRESS_WEB_PORTS, shellQuote, startEgressDaemon, type EgressCommand,
} from "./egress-command.ts";
import { ENGINE_STEP_BUDGET_MS, type EngineBox } from "./engine-computer.ts";
import { REMOTE_ENGINE_BASE } from "./engine-placement.ts";

export const EGRESS_SCRIPT_DIR = `${REMOTE_ENGINE_BASE}/egress`;
export const EGRESS_POLICY_FILE = "/etc/chromium/policies/managed/laterdog-egress.json";
export const HOME_WINDOW = 128 * 1024;
const HOME_CREDIT_BATCH = 16 * 1024;
const STDIN_BATCH = 192 * 1024;
export const MAX_UNSENT = 8 * 1024 * 1024;
const SCRIPT_MISSING = 43;
const DAEMON_DOWN = 44;
const RECORD_VERSION = 1;
const FINISH_MS = 30_000;

export type MacMode = "ask" | "always" | "never";
export type EgressRoute = "mac" | "direct";

export interface EgressTunnel {
  connected(): boolean;
  open(host: string, port: number): Promise<Duplex | null>;
  current(): { id: string; name: string } | null;
}

export interface EgressMachine {
  key: string;
  personalBox: boolean;
  box: Pick<EngineBox, "exec" | "write">;
  stream(): Promise<WebSocket>;
}

export interface EngineEgress {
  env: Record<string, string>;
  linked(link: { once(event: "close", listener: () => void): unknown }): void;
}

export interface RouteFacts {
  on: boolean;
  mac: { id: string } | null;
  macMode: MacMode | undefined;
  ownerTurn: boolean;
  host: string;
  port: number;
  direct?: Iterable<string>;
}

export function egressRoute(facts: RouteFacts): EgressRoute {
  if (!facts.on || !facts.mac || facts.macMode === "never" || !facts.ownerTurn) return "direct";
  if (!EGRESS_WEB_PORTS.has(facts.port)) return "direct";
  const host = bareHost(facts.host);
  if (directHost(host, facts.direct)) return "direct";
  if (isIP(host)) return publicAddress(host) ? "mac" : "direct";
  return host.includes(".") ? "mac" : "direct";
}

export type DirectReason = "noMac" | "notOwner" | "rule" | "failed";

export function directReason(facts: RouteFacts): DirectReason {
  if (!facts.on || !facts.mac || facts.macMode === "never") return "noMac";
  return facts.ownerTurn ? "rule" : "notOwner";
}

export function egressPacScript(): string {
  return [
    "function FindProxyForURL(url, host) {",
    `  if (isPlainHostName(host) || host === "localhost" || shExpMatch(host, "127.*") || host === "[::1]") return "DIRECT";`,
    `  return "PROXY ${EGRESS_HOST}:${EGRESS_PORT}; DIRECT";`,
    "}",
  ].join("\n");
}

export function egressPolicy(): string {
  return JSON.stringify({
    ProxyMode: "pac_script",
    ProxyPacUrl: `data:application/x-ns-proxy-autoconfig;base64,${Buffer.from(egressPacScript()).toString("base64")}`,
    WebRtcIPHandling: "disable_non_proxied_udp",
  }, null, 2);
}

const daemonPattern = (name: string) => `^[^ ]*node [^ ]*/egress/${name}\\.js daemon$`;
const ANY_DAEMON = daemonPattern("[0-9a-f]{16}");

export function ensureCommand(path: string, sha: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1, -".js".length);
  const policy = Buffer.from(egressPolicy()).toString("base64");
  return [
    "umask 077",
    `script=${shellQuote(path)}`,
    `test -f "$script" && test "$(sha256sum "$script" | cut -d' ' -f1)" = ${shellQuote(sha)} || exit ${SCRIPT_MISSING}`,
    `if ! pgrep -u "$(id -u)" -f ${shellQuote(daemonPattern(name))} >/dev/null; then`,
    `  if pkill -u "$(id -u)" -f ${shellQuote(ANY_DAEMON)}; then for _ in $(seq 1 30); do ${EGRESS_LISTENING} || break; sleep 0.1; done; fi`,
    `  ${startEgressDaemon(path)}`,
    "fi",
    `policy=$(printf %s ${shellQuote(policy)} | base64 -d)`,
    `printf '%s\\n' "$policy" | cmp -s - ${shellQuote(EGRESS_POLICY_FILE)} || printf '%s\\n' "$policy" | sudo -n install -D -m 644 /dev/stdin ${shellQuote(EGRESS_POLICY_FILE)} || echo policy-unwritten`,
    `for _ in $(seq 1 30); do if ${EGRESS_LISTENING}; then exit 0; fi; sleep 0.1; done`,
    `exit ${DAEMON_DOWN}`,
  ].join("\n");
}

export const tidyCommand = (): string => `sudo -n rm -f ${shellQuote(EGRESS_POLICY_FILE)}`;

export function installCommand(staged: string, path: string, sha: string): string {
  const dir = path.slice(0, path.lastIndexOf("/"));
  const name = path.slice(path.lastIndexOf("/") + 1);
  return [
    "set -e",
    `trap ${shellQuote(`rm -f ${shellQuote(staged)}`)} EXIT`,
    `test "$(sha256sum ${shellQuote(staged)} | cut -d' ' -f1)" = ${shellQuote(sha)}`,
    `chmod 600 ${shellQuote(staged)}`,
    `mv -f ${shellQuote(staged)} ${shellQuote(path)}`,
    `find ${shellQuote(dir)} -maxdepth 1 -name '*.js' ! -name ${shellQuote(name)} -delete`,
  ].join("\n");
}

let bundledScript: Buffer | undefined;
export function egressScript(): Buffer {
  if (!bundledScript) {
    const source = join(SERVER_ROOT, "laterdog", "egress-local.ts");
    const built = existsSync(source) ? join(SERVER_ROOT, "..", "dist-server", "laterdog", "egress-local.js") : join(SERVER_ROOT, "laterdog", "egress-local.js");
    bundledScript = existsSync(built) ? readFileSync(built) : Buffer.from(createRequire(import.meta.url)("esbuild").buildSync({
      entryPoints: [source], write: false, bundle: true, platform: "node", target: "node24", format: "esm",
    }).outputFiles[0].contents);
  }
  return bundledScript;
}

export function baseUrlHosts(env: Record<string, string | undefined> | undefined): string[] {
  const hosts: string[] = [];
  for (const [name, value] of Object.entries(env ?? {})) {
    if (!name.endsWith("_BASE_URL") || !value) continue;
    try { hosts.push(bareHost(new URL(value).hostname)); } catch {}
  }
  return hosts.filter(Boolean);
}

interface AttachHooks {
  decide(host: string, port: number): Promise<Duplex | null>;
  possible(): boolean;
  revoked(): boolean;
  ready(): void;
  gone(link: AttachLink): void;
}

class Relay {
  private sendCredit = 0;
  private pending: Buffer | null = null;
  private received = 0;
  private consumed = 0;
  private credited = HOME_WINDOW;
  private macEnded = false;
  private macClosed = false;
  private endSent = false;
  private daemonEnded = false;
  private closed = false;
  private readonly link: AttachLink;
  readonly id: number;
  private readonly duplex: Duplex;
  constructor(link: AttachLink, id: number, duplex: Duplex) {
    this.link = link;
    this.id = id;
    this.duplex = duplex;
  }

  start(): void {
    this.duplex.on("data", (chunk: Buffer) => {
      this.pending = this.pending ? Buffer.concat([this.pending, chunk]) : chunk;
      this.pump();
    });
    this.duplex.on("end", () => { this.macEnded = true; this.pump(); });
    this.duplex.on("error", () => this.close(true));
    this.duplex.on("close", () => {
      if (this.macEnded && this.pending && !this.closed) this.macClosed = true;
      else this.close(true);
    });
  }

  private pump(): void {
    while (this.pending && this.sendCredit > 0 && !this.closed) {
      const pending = this.pending;
      const size = Math.min(pending.length, this.sendCredit, MAX_DATA_BYTES);
      this.sendCredit -= size;
      this.pending = size === pending.length ? null : pending.subarray(size);
      this.link.send(encodeFrame(Frame.data, this.id, pending.subarray(0, size)));
    }
    if (this.closed) return;
    if (this.pending) { this.duplex.pause(); return; }
    if (this.macEnded && !this.endSent) { this.endSent = true; this.link.send(encodeFrame(Frame.end, this.id)); }
    if (this.macClosed) { this.close(true); return; }
    if (this.endSent) return;
    this.duplex.resume();
  }

  credit(bytes: number): void {
    if (bytes <= 0 || this.sendCredit + bytes > STREAM_WINDOW) { this.close(true); return; }
    this.sendCredit += bytes;
    this.pump();
  }

  data(payload: Buffer): void {
    if (this.closed) return;
    const size = payload.length;
    if (this.received + size > this.credited) { this.close(true); return; }
    this.received += size;
    this.duplex.write(payload, () => {
      this.consumed += size;
      this.grant();
    });
  }

  private grant(): void {
    const owed = this.consumed + HOME_WINDOW - this.credited;
    if (owed <= 0 || this.closed) return;
    if (owed < HOME_CREDIT_BATCH && this.received > this.consumed) return;
    this.credited += owed;
    this.link.send(creditFrame(this.id, owed));
  }

  end(): void {
    this.daemonEnded = true;
    this.duplex.end();
  }

  closedByDaemon(): void {
    if (this.closed) return;
    const finishing = this.daemonEnded && !this.duplex.writableFinished;
    this.forget();
    if (!finishing) { this.duplex.destroy(); return; }
    const stop = setTimeout(() => this.duplex.destroy(), FINISH_MS);
    stop.unref();
    this.duplex.once("finish", () => { clearTimeout(stop); this.duplex.destroy(); });
  }

  close(tell: boolean): void {
    if (this.closed) return;
    this.forget();
    if (tell) this.link.send(encodeFrame(Frame.close, this.id));
    this.duplex.destroy();
  }

  finishing(): boolean {
    return !this.closed && (!this.duplex.destroyed || this.macClosed);
  }

  private forget(): void {
    this.closed = true;
    this.pending = null;
    this.link.relays.delete(this.id);
    this.link.settled();
  }
}

class AttachLink {
  readonly relays = new Map<number, Relay>();
  private readonly deciding = new Set<number>();
  private readonly reader = new FrameReader();
  private outgoing: Buffer[] = [];
  private outgoingBytes = 0;
  private flushing = false;
  private alive = true;
  private sentState: number | null = null;
  private heardState: number | null = null;
  private asked = 0;
  private readonly hearing = new Map<number, { state: number | null; heard: (reached: boolean) => void }>();
  private retiring: NodeJS.Timeout | null = null;
  private readonly ping: NodeJS.Timeout;
  closed = false;
  ready = false;
  private readonly socket: WebSocket;
  private readonly hooks: AttachHooks;

  constructor(socket: WebSocket, command: string, hooks: AttachHooks, pingMs: number) {
    this.socket = socket;
    this.hooks = hooks;
    socket.on("message", raw => this.message(String(raw)));
    socket.on("close", () => this.close());
    socket.on("error", () => this.close());
    this.raw({ channel: "start", input: { command } });
    this.ping = setInterval(() => {
      if (!this.alive) { this.close(); return; }
      this.alive = false;
      this.send(encodeFrame(Frame.ping, 0));
    }, pingMs);
    this.ping.unref();
  }

  private raw(value: unknown): void {
    if (!this.closed && this.socket.readyState === 1) this.socket.send(JSON.stringify(value));
  }

  send(frame: Buffer): void {
    if (this.closed) return;
    if (this.outgoingBytes + frame.length + (this.socket.bufferedAmount ?? 0) > MAX_UNSENT) {
      this.outgoing = [];
      this.outgoingBytes = 0;
      this.close();
      return;
    }
    this.outgoing.push(frame);
    this.outgoingBytes += frame.length;
    if (this.flushing) return;
    this.flushing = true;
    setImmediate(() => this.flush());
  }

  private flush(): void {
    this.flushing = false;
    while (this.outgoing.length && !this.closed) {
      const batch: Buffer[] = [];
      let size = 0;
      while (this.outgoing.length && (size === 0 || size + this.outgoing[0].length <= STDIN_BATCH)) {
        const frame = this.outgoing.shift()!;
        batch.push(frame);
        size += frame.length;
      }
      this.outgoingBytes -= size;
      this.raw({ channel: "stdin", data: Buffer.concat(batch).toString("base64") });
    }
  }

  private message(text: string): void {
    let frame: { channel?: string; data?: string };
    try { frame = JSON.parse(text); } catch { return; }
    if (frame.channel === "ping") { this.raw({ channel: "pong" }); return; }
    if (frame.channel === "exit" || frame.channel === "error") { this.close(); return; }
    if (frame.channel !== "stdout" || typeof frame.data !== "string") return;
    let frames: EgressFrame[];
    try { frames = this.reader.push(Buffer.from(frame.data, "base64")); } catch { this.close(); return; }
    for (const each of frames) {
      if (this.closed) return;
      this.receive(each);
    }
  }

  private receive(frame: EgressFrame): void {
    if (frame.type === Frame.hello) {
      if (frame.payload[0] !== EGRESS_PROTOCOL) { this.close(); return; }
      this.ready = true;
      this.alive = true;
      this.hooks.ready();
      this.refresh();
      return;
    }
    if (frame.type === Frame.pong) {
      this.alive = true;
      const waiting = this.hearing.get(frame.id);
      if (!waiting) return;
      this.hearing.delete(frame.id);
      this.heardState = waiting.state;
      waiting.heard(true);
      return;
    }
    if (frame.type === Frame.open) { this.open(frame.id, frame.payload); return; }
    if (frame.type === Frame.close && this.deciding.delete(frame.id)) return;
    const relay = this.relays.get(frame.id);
    if (!relay) return;
    if (frame.type === Frame.data) relay.data(frame.payload);
    else if (frame.type === Frame.credit) relay.credit(readCredit(frame.payload));
    else if (frame.type === Frame.end) relay.end();
    else if (frame.type === Frame.close) relay.closedByDaemon();
  }

  private open(id: number, payload: Buffer): void {
    const target = readOpen(payload);
    if (!target || this.retiring || this.relays.has(id) || this.deciding.has(id) || this.relays.size + this.deciding.size >= MAX_ATTACH_STREAMS) {
      this.send(byteFrame(Frame.route, id, Route.direct));
      return;
    }
    this.deciding.add(id);
    const answer = (duplex: Duplex | null) => {
      const wanted = this.deciding.delete(id);
      if (!wanted || this.closed) { duplex?.destroy(); return; }
      if (!duplex || duplex.destroyed || this.retiring) { duplex?.destroy(); this.send(byteFrame(Frame.route, id, Route.direct)); return; }
      const relay = new Relay(this, id, duplex);
      this.relays.set(id, relay);
      this.send(byteFrame(Frame.route, id, Route.mac));
      this.send(creditFrame(id, HOME_WINDOW));
      relay.start();
    };
    this.hooks.decide(target.host, target.port).then(answer, () => answer(null));
  }

  refresh(): void {
    if (!this.ready || this.closed || this.retiring) return;
    if (this.relays.size && this.hooks.revoked()) for (const relay of this.relays.values()) relay.close(true);
    const state = this.hooks.possible() ? AttachState.ask : AttachState.direct;
    if (state === this.sentState) return;
    this.sentState = state;
    this.heardState = null;
    this.send(byteFrame(Frame.state, 0, state));
  }

  heard(limitMs: number): Promise<boolean> {
    if (!this.ready || this.closed || this.retiring) return Promise.resolve(false);
    if (this.heardState === this.sentState) return Promise.resolve(true);
    this.asked = this.asked % 0x7fffffff + 1;
    const id = this.asked;
    return new Promise(resolve => {
      const timer = setTimeout(() => { this.hearing.delete(id); resolve(false); }, limitMs);
      timer.unref();
      this.hearing.set(id, { state: this.sentState, heard: reached => { clearTimeout(timer); resolve(reached); } });
      this.send(encodeFrame(Frame.ping, id));
    });
  }

  retire(): void {
    if (this.closed || this.retiring) return;
    for (const relay of this.relays.values()) if (!relay.finishing()) relay.close(true);
    if (!this.relays.size) { this.close(); return; }
    this.retiring = setTimeout(() => this.close(), FINISH_MS);
    this.retiring.unref();
    if (this.ready && this.sentState !== AttachState.direct) {
      this.sentState = AttachState.direct;
      this.heardState = null;
      this.send(byteFrame(Frame.state, 0, AttachState.direct));
    }
  }

  settled(): void {
    if (this.retiring && !this.closed && !this.relays.size) this.close();
  }

  close(): void {
    if (this.closed) return;
    this.flush();
    this.closed = true;
    clearInterval(this.ping);
    if (this.retiring) clearTimeout(this.retiring);
    for (const relay of this.relays.values()) relay.close(false);
    this.relays.clear();
    this.deciding.clear();
    for (const waiting of this.hearing.values()) waiting.heard(false);
    this.hearing.clear();
    try { this.socket.send(JSON.stringify({ channel: "stop" })); } catch {}
    try { this.socket.close(); } catch {}
    this.hooks.gone(this);
  }
}

export interface EgressTiming {
  lingerMs: number;
  sweepMs: number;
  ensureMs: number;
  pingMs: number;
  routeMs: number;
  reachMs: number;
  retryMs: readonly number[];
}

export const EGRESS_TIMING: EgressTiming = {
  lingerMs: 30_000, sweepMs: 10_000, ensureMs: 60_000, pingMs: 20_000, routeMs: 8_000, reachMs: 6_000, retryMs: [2_000, 5_000, 15_000, 60_000],
};

export interface EgressCounts extends Record<DirectReason, number> {
  mac: number;
  direct: number;
}

export interface EgressTally extends EgressCounts {
  threadId: string;
  botId: string;
  computer: string;
}

export interface ComputerEgressOptions {
  tunnel: EgressTunnel;
  setting(): { on: boolean };
  macMode(macId: string): MacMode;
  ownerTurn(botId: string): boolean;
  turnLive(threadId: string): boolean;
  quiet?(botId: string): boolean;
  directHosts?: readonly string[];
  script?: () => Buffer;
  record?: string;
  timing?: Partial<EgressTiming>;
  log?: (line: string) => void;
  tally?: (turn: EgressTally) => void;
}

interface Place {
  machine: EgressMachine;
  holders: Map<symbol, string>;
  linger: NodeJS.Timeout | null;
  link: AttachLink | null;
  opening: boolean;
  retries: number;
  retry: NodeJS.Timeout | null;
  changed: Set<() => void>;
  unheard: boolean;
  after: { botId: string; threadId: string } | null;
}

export class ComputerEgress {
  private readonly timing: EgressTiming;
  private readonly places = new Map<string, Place>();
  private readonly turns = new Map<string, Map<string, (ownerTurn?: string) => void>>();
  private readonly ownerTurns = new Set<string>();
  private readonly turnBots = new Map<string, string>();
  private readonly engines = new Map<string, { botId: string; machine: EgressMachine }>();
  private readonly ensured = new Map<string, { at: number; up: boolean }>();
  private readonly ensuring = new Map<string, Promise<boolean>>();
  private readonly tidying = new Map<string, Promise<void>>();
  private readonly counted = new Map<string, EgressCounts>();
  private readonly browserLeftOut = new Set<string>();
  private readonly direct: Set<string>;
  private touched: Set<string> | null = null;
  private sweep: NodeJS.Timeout | null = null;
  private wasOn = false;
  private built: { bytes: Buffer; sha: string; path: string } | null = null;
  private readonly options: ComputerEgressOptions;

  constructor(options: ComputerEgressOptions) {
    this.options = options;
    this.timing = { ...EGRESS_TIMING, ...options.timing };
    this.direct = new Set((options.directHosts ?? []).map(bareHost).filter(Boolean));
  }

  on(): boolean {
    try { return this.options.setting().on === true; } catch { return false; }
  }

  directHosts(): string[] {
    return [...this.direct];
  }

  route(botId: string, host: string, port: number): EgressRoute {
    return egressRoute(this.facts(botId, host, port));
  }

  private facts(botId: string, host: string, port: number): RouteFacts {
    const mac = this.options.tunnel.connected() ? this.options.tunnel.current() : null;
    return {
      on: this.on(), mac, macMode: mac ? this.options.macMode(mac.id) : undefined, ownerTurn: this.options.ownerTurn(botId),
      host, port, direct: this.direct,
    };
  }

  script(): { bytes: Buffer; sha: string; path: string } {
    if (this.built) return this.built;
    const bytes = (this.options.script ?? egressScript)();
    const sha = createHash("sha256").update(bytes).digest("hex");
    this.built = { bytes, sha, path: `${EGRESS_SCRIPT_DIR}/${sha.slice(0, 16)}.js` };
    return this.built;
  }

  async ensure(machine: EgressMachine, force = false): Promise<boolean> {
    if (!this.on()) { await this.tidy(machine); return false; }
    const last = this.ensured.get(machine.key);
    if (!force && last && Date.now() - last.at < this.timing.ensureMs) return last.up;
    const running = this.ensuring.get(machine.key);
    if (running) return running;
    const work = this.prepare(machine).catch(() => false).then(up => {
      this.ensured.set(machine.key, { at: Date.now(), up });
      this.ensuring.delete(machine.key);
      return up;
    });
    this.ensuring.set(machine.key, work);
    return work;
  }

  private async prepare(machine: EgressMachine): Promise<boolean> {
    const { bytes, sha, path } = this.script();
    this.remember(machine.key, true);
    let result = await machine.box.exec(ensureCommand(path, sha), ENGINE_STEP_BUDGET_MS);
    if (result.exitCode === SCRIPT_MISSING) {
      const made = await machine.box.exec(`umask 077; mkdir -p ${shellQuote(EGRESS_SCRIPT_DIR)}`, ENGINE_STEP_BUDGET_MS);
      if (made.exitCode !== 0) return false;
      const staged = `${EGRESS_SCRIPT_DIR}/install-${randomUUID()}.tmp`;
      await machine.box.write(staged, bytes);
      const placed = await machine.box.exec(installCommand(staged, path, sha), ENGINE_STEP_BUDGET_MS);
      if (placed.exitCode !== 0) return false;
      result = await machine.box.exec(ensureCommand(path, sha), ENGINE_STEP_BUDGET_MS);
    }
    const leftOut = result.stdout.includes("policy-unwritten");
    if (leftOut && !this.browserLeftOut.has(machine.key)) this.options.log?.(`${machine.key} kept its browser settings; only commands use the Mac`);
    if (leftOut) this.browserLeftOut.add(machine.key);
    else this.browserLeftOut.delete(machine.key);
    if (result.exitCode !== 0) this.options.log?.(`${machine.key} egress daemon did not start (${result.exitCode})`);
    return result.exitCode === 0;
  }

  async tidy(machine: EgressMachine): Promise<void> {
    if (!this.touchedKeys().has(machine.key)) return;
    const running = this.tidying.get(machine.key);
    if (running) return running;
    const work = machine.box.exec(tidyCommand(), ENGINE_STEP_BUDGET_MS).then(result => {
      if (result.exitCode === 0) { this.remember(machine.key, false); this.ensured.delete(machine.key); }
    }, () => {}).finally(() => this.tidying.delete(machine.key));
    this.tidying.set(machine.key, work);
    return work;
  }

  private touchedKeys(): Set<string> {
    if (this.touched) return this.touched;
    this.touched = new Set();
    if (this.options.record) {
      try {
        const saved = JSON.parse(readFileSync(this.options.record, "utf8")) as { version?: unknown; computers?: unknown };
        if (saved.version === RECORD_VERSION && Array.isArray(saved.computers)) {
          for (const key of saved.computers) if (typeof key === "string") this.touched.add(key);
        }
      } catch {}
    }
    return this.touched;
  }

  private remember(key: string, touched: boolean): void {
    const keys = this.touchedKeys();
    if (keys.has(key) === touched) return;
    if (touched) keys.add(key);
    else keys.delete(key);
    if (!this.options.record) return;
    try { writeFileAtomic(this.options.record, JSON.stringify({ version: RECORD_VERSION, computers: [...keys] }), { mode: 0o600 }); } catch {}
  }

  hold(botId: string, machine: EgressMachine): (ownerTurn?: string) => void {
    let place = this.places.get(machine.key);
    if (!place) {
      place = { machine, holders: new Map(), linger: null, link: null, opening: false, retries: 0, retry: null, changed: new Set(), unheard: false, after: null };
      this.places.set(machine.key, place);
    }
    place.machine = machine;
    const held = place;
    this.settle(held);
    const token = Symbol(botId);
    held.holders.set(token, botId);
    if (held.linger) { clearTimeout(held.linger); held.linger = null; }
    this.watch();
    this.connect(held);
    held.link?.refresh();
    let released = false;
    return ownerTurn => {
      if (released) return;
      released = true;
      held.holders.delete(token);
      if (held.holders.size || held.linger) return;
      held.after = ownerTurn ? { botId, threadId: ownerTurn } : null;
      held.linger = setTimeout(() => {
        held.linger = null;
        if (!held.holders.size) this.drop(held);
      }, this.timing.lingerMs);
      held.linger.unref();
      held.link?.refresh();
    };
  }

  holdTurn(threadId: string, botId: string, machine: EgressMachine): void {
    const held = this.turns.get(threadId) ?? new Map<string, (ownerTurn?: string) => void>();
    if (held.has(machine.key)) {
      const place = this.places.get(machine.key);
      if (place) place.machine = machine;
      return;
    }
    held.set(machine.key, this.hold(botId, machine));
    this.turns.set(threadId, held);
    this.turnBots.set(threadId, botId);
  }

  endTurn(threadId: string): void {
    const held = this.turns.get(threadId);
    if (!held) return;
    this.turns.delete(threadId);
    const botId = this.turnBots.get(threadId) ?? "";
    this.turnBots.delete(threadId);
    const ownerTurn = this.ownerTurns.delete(threadId) ? threadId : undefined;
    for (const [computer, release] of held) {
      release(ownerTurn);
      const sent = this.counted.get(computer);
      if (!sent) continue;
      this.counted.delete(computer);
      try { this.options.tally?.({ threadId, botId, computer, ...sent }); } catch {}
    }
  }

  private count(place: Place, way: "mac" | DirectReason): void {
    const sent = this.counted.get(place.machine.key) ?? { mac: 0, direct: 0, noMac: 0, notOwner: 0, rule: 0, failed: 0 };
    sent[way] += 1;
    if (way !== "mac") sent.direct += 1;
    this.counted.set(place.machine.key, sent);
  }

  async forTool(threadId: string, botId: string, machine: EgressMachine): Promise<EgressCommand | undefined> {
    if (!this.on()) { void this.tidy(machine); return undefined; }
    if (!await this.ensure(machine) || !this.on()) return undefined;
    this.holdTurn(threadId, botId, machine);
    await this.reached(machine);
    const owner = this.turns.has(threadId) && this.options.ownerTurn(botId);
    if (owner) this.ownerTurns.add(threadId);
    else this.ownerTurns.delete(threadId);
    return owner ? egressCommand(this.script().path, this.direct) : undefined;
  }

  private settle(place: Place): void {
    const after = place.after;
    place.after = null;
    const sent = after && this.counted.get(place.machine.key);
    if (!after || !sent) return;
    this.counted.delete(place.machine.key);
    try { this.options.tally?.({ threadId: after.threadId, botId: after.botId, computer: place.machine.key, ...sent }); } catch {}
  }

  private riders(place: Place): string[] {
    if (place.holders.size) return [...new Set(place.holders.values())];
    return place.after ? [place.after.botId] : [];
  }

  private owned(place: Place, botId: string): boolean {
    if (this.options.ownerTurn(botId)) return true;
    return !place.holders.size && place.after?.botId === botId && Boolean(this.options.quiet?.(botId));
  }

  private async reached(machine: EgressMachine): Promise<void> {
    const place = this.places.get(machine.key);
    if (!place || !this.possible(place)) return;
    const end = Date.now() + this.timing.reachMs;
    while (this.places.get(machine.key) === place && place.holders.size && !place.retry && !place.retries) {
      const left = end - Date.now();
      if (left <= 0) break;
      if (place.link?.ready) {
        place.link.refresh();
        if (await place.link.heard(left)) { place.unheard = false; return; }
        break;
      }
      if (!place.link && !place.opening) break;
      const waiting = place.changed;
      await new Promise<void>(resolve => {
        const done = () => { clearTimeout(timer); waiting.delete(done); resolve(); };
        const timer = setTimeout(done, left);
        timer.unref();
        waiting.add(done);
      });
    }
    if (place.unheard || !this.possible(place)) return;
    place.unheard = true;
    this.options.log?.(`${machine.key} did not confirm the Mac route in time; its steps may leave from later.dog Cloud until it does`);
  }

  private stir(place: Place): void {
    for (const done of [...place.changed]) done();
  }

  async forEngine(threadId: string, botId: string, machine: EgressMachine, launchEnv?: Record<string, string | undefined>): Promise<EngineEgress | null> {
    if (!this.on()) { void this.tidy(machine); return null; }
    if (!await this.ensure(machine) || !this.on()) return null;
    const own = baseUrlHosts(launchEnv);
    for (const host of own) this.direct.add(host);
    this.holdTurn(threadId, botId, machine);
    return {
      env: egressProxyEnv([...this.direct]),
      linked: link => {
        const engine = { botId, machine };
        this.engines.set(threadId, engine);
        link.once("close", () => { if (this.engines.get(threadId) === engine) this.engines.delete(threadId); });
      },
    };
  }

  turnStarted(threadId: string): void {
    const engine = this.engines.get(threadId);
    if (!engine || !this.on()) return;
    void this.ensure(engine.machine).then(up => {
      if (up && this.options.turnLive(threadId) && this.engines.get(threadId) === engine) this.holdTurn(threadId, engine.botId, engine.machine);
    });
  }

  refresh(): void {
    const on = this.on();
    if (this.wasOn && !on) {
      for (const threadId of this.turns.keys()) this.endTurn(threadId);
      for (const place of this.places.values()) { void this.tidy(place.machine); this.drop(place); }
      this.ensured.clear();
    }
    this.wasOn = on;
    for (const threadId of this.turns.keys()) if (!this.options.turnLive(threadId)) this.endTurn(threadId);
    for (const place of this.places.values()) {
      if (!this.options.tunnel.connected()) { place.link?.retire(); continue; }
      this.connect(place);
      place.link?.refresh();
    }
    if (!this.turns.size && !this.places.size && this.sweep) { clearInterval(this.sweep); this.sweep = null; }
  }

  holding(): Array<{ key: string; holders: number; attached: boolean }> {
    return [...this.places.values()].map(place => ({ key: place.machine.key, holders: place.holders.size, attached: Boolean(place.link?.ready) }));
  }

  close(): void {
    if (this.sweep) { clearInterval(this.sweep); this.sweep = null; }
    for (const threadId of this.turns.keys()) this.endTurn(threadId);
    for (const place of this.places.values()) this.drop(place);
  }

  private watch(): void {
    this.wasOn = this.wasOn || this.on();
    if (this.sweep) return;
    this.sweep = setInterval(() => this.refresh(), this.timing.sweepMs);
    this.sweep.unref();
  }

  private possible(place: Place): boolean {
    const riders = this.riders(place);
    if (!this.on() || !riders.length) return false;
    const mac = this.options.tunnel.connected() ? this.options.tunnel.current() : null;
    if (!mac || this.options.macMode(mac.id) === "never") return false;
    return riders.every(botId => this.owned(place, botId));
  }

  private revoked(place: Place): boolean {
    if (!this.on()) return true;
    const mac = this.options.tunnel.connected() ? this.options.tunnel.current() : null;
    if (!mac || this.options.macMode(mac.id) === "never") return true;
    return !this.riders(place).every(botId => this.owned(place, botId));
  }

  private decide(place: Place, host: string, port: number): Promise<Duplex | null> {
    return this.throughMac(place, host, port).then(answer => {
      const direct = typeof answer === "string";
      this.count(place, direct ? answer : "mac");
      return direct ? null : answer;
    });
  }

  private throughMac(place: Place, host: string, port: number): Promise<Duplex | DirectReason> {
    const bots = this.riders(place);
    if (!bots.length) return Promise.resolve("notOwner");
    for (const botId of bots) {
      const facts = { ...this.facts(botId, host, port), ownerTurn: this.owned(place, botId) };
      if (egressRoute(facts) !== "mac") return Promise.resolve(directReason(facts));
    }
    return new Promise(resolve => {
      let settled = false;
      const timer = setTimeout(() => { settled = true; resolve("failed"); }, this.timing.routeMs);
      timer.unref();
      this.options.tunnel.open(host, port).then(duplex => {
        clearTimeout(timer);
        if (settled || (duplex && this.revoked(place))) { duplex?.destroy(); if (!settled) { settled = true; resolve("failed"); } return; }
        settled = true;
        resolve(duplex ?? "failed");
      }, () => {
        clearTimeout(timer);
        if (!settled) { settled = true; resolve("failed"); }
      });
    });
  }

  private connect(place: Place): void {
    if (place.link || place.opening || place.retry || !place.holders.size) return;
    if (!this.on() || !this.options.tunnel.connected()) return;
    place.opening = true;
    const { path } = this.script();
    place.machine.stream().then(socket => {
      place.opening = false;
      this.stir(place);
      if (this.places.get(place.machine.key) !== place || !place.holders.size) { try { socket.close(); } catch {} return; }
      place.link = new AttachLink(socket, `exec node ${shellQuote(path)} attach`, {
        decide: (host, port) => this.decide(place, host, port),
        possible: () => this.possible(place),
        revoked: () => this.revoked(place),
        ready: () => { place.retries = 0; this.stir(place); },
        gone: link => {
          if (place.link === link) place.link = null;
          this.stir(place);
          if (!this.on() || !this.options.tunnel.connected()) return;
          if (link.ready) this.connect(place);
          else this.retry(place);
        },
      }, this.timing.pingMs);
    }, () => {
      place.opening = false;
      this.retry(place);
      this.stir(place);
    });
  }

  private retry(place: Place): void {
    if (place.retry || !place.holders.size || this.places.get(place.machine.key) !== place) return;
    const delay = this.timing.retryMs[Math.min(place.retries, this.timing.retryMs.length - 1)];
    place.retries += 1;
    place.retry = setTimeout(() => {
      place.retry = null;
      if (!place.holders.size || !this.on()) return;
      void this.ensure(place.machine, true).then(up => { if (up) this.connect(place); else this.retry(place); });
    }, delay);
    place.retry.unref();
  }

  private drop(place: Place): void {
    this.settle(place);
    if (place.linger) { clearTimeout(place.linger); place.linger = null; }
    if (place.retry) { clearTimeout(place.retry); place.retry = null; }
    place.holders.clear();
    if (this.places.get(place.machine.key) === place) this.places.delete(place.machine.key);
    place.link?.close();
    place.link = null;
    this.stir(place);
  }
}

type MachineHandle = { box: Pick<EngineBox, "exec" | "write">; stream(): Promise<WebSocket> };

export function egressMachine(key: string, personalBox: boolean, machine: MachineHandle): EgressMachine {
  return { key, personalBox, box: machine.box, stream: () => machine.stream() };
}

export function egressMachineWhenUsed(key: string, personalBox: boolean, open: () => Promise<MachineHandle>): EgressMachine {
  return {
    key, personalBox,
    box: {
      exec: async (command, timeoutMs) => (await open()).box.exec(command, timeoutMs),
      write: async (path, bytes) => (await open()).box.write(path, bytes),
    },
    stream: async () => (await open()).stream(),
  };
}
