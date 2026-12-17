import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { appendFileSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { writeFileAtomic } from "../atomic.ts";
import { basename, join } from "node:path";
import { gzipSync } from "node:zlib";
import WebSocket from "ws";
import { claudeProjectSlug } from "./claude-project.ts";
import { computersConnection, computersKey, savedTrial } from "./cloud-computers.ts";
import { engineScripts } from "./engine-computer.ts";
import { noteDiagnostic } from "./diagnostics-journal.ts";
import { notePlacement, REMOTE_ENGINE_BASE, REMOTE_ENGINES_FILE, type ClaudeRemotePlan, type EngineOpener } from "./engine-placement.ts";
import type { EngineLink } from "./engine-remote.ts";
import { sessionTail } from "./session-tail.ts";
import { stopCause } from "./engine-stop-words.ts";

export const POOL_RELAY = `${REMOTE_ENGINE_BASE}/cli/pool-relay`;
export const POOL_ROOT = "/pool";
export const POOL_SHELL_DIR = "/usr/local/lib/laterdog-pool/bin";
export const POOL_COMMAND_MS = 60_000;
export const POOL_ENGINE_ENV: Readonly<Record<string, string>> = {
  LANG: "C.UTF-8",
  PIP_NO_INDEX: "1",
  PIP_DISABLE_PIP_VERSION_CHECK: "1",
  npm_config_offline: "true",
  npm_config_update_notifier: "false",
};
const OPEN_TIMEOUT_MS = 120_000;
const ATTACH_TIMEOUT_MS = 20_000;
export const POOL_PING_MS = 15_000;
export const POOL_SILENT_MS = 45_000;
export const POOL_EXIT_LINE = JSON.stringify({ type: "native_exit", code: null, signal: "SIGKILL" });
const CLAUDE_CLI = "@anthropic-ai/claude-code";
export const POOL_AVOID_MS = 10 * 60_000;
export const POOL_LOST_REASON = "engine machine lost";
export const POOL_KEEP_ENV = "LATERDOG_ENGINE_KEEP";
export const POOL_REST_FRAME = JSON.stringify({ channel: "rest" });
export const POOL_WAKE_FRAME = JSON.stringify({ channel: "wake" });
export interface PoolEngineLink extends EngineLink { rest(resting: boolean): void }
const poolThreads = new Map<string, PoolEngineLink>();
export const onPool = (threadId: string): boolean => poolThreads.has(threadId);
export const restOnPool = (threadId: string, resting: boolean): void => poolThreads.get(threadId)?.rest(resting);
export const POOL_NOTE = "\n\nWhere you work: this chat runs on a shared engine machine. Your built-in file, search and shell tools act on a scratch folder there. Scratch is not your working folder: it is not saved and can be cleared at any time, so never tell the person a file you made in scratch is saved. For your own files, pictures you saved included, use the folder tool (list, read, search, write, edit, delete); if it says a change was not saved, tell the person it was not saved. For builds, tests, installs and long or heavy commands use run_on_computer.\n";
const poolLosses = new Map<string, { at: number; why: string; taken: boolean; memory: boolean; avoid: boolean }>();
const CLEAN_CLOSES = ["closed by the home", "pool relay exited 0", "pool closed the engine: idle", "pool closed the engine: closed"];
const MEMORY_CLOSE = "pool closed the engine: memory";
const LOSS_FRESH_MS = 2 * 60_000;

export function notePoolLoss(botId: string, threadId: string, why = "", now = Date.now()): void {
  poolLosses.set(poolChat(botId, threadId), { at: now, why, taken: false, memory: why.startsWith(MEMORY_CLOSE), avoid: false });
}

export function poolLossCause(botId: string, threadId: string, now = Date.now()): string | null {
  const loss = poolLosses.get(poolChat(botId, threadId));
  return loss && !loss.taken && now - loss.at <= LOSS_FRESH_MS ? loss.why : null;
}

const LOSS_WHEN: Record<string, string> = {
  "pool closed the engine: disk_full": "when the shared engine machine ran short of disk space and closed this chat's engine, whose scratch folder was the largest",
  "pool closed the engine: memory": "when the shared engine machine closed this chat's engine to free memory",
};

export function whenPoolLost(why: string): string {
  return LOSS_WHEN[why] ?? "when this chat's engine on the shared engine machine stopped";
}

export function poolAvoided(botId: string, threadId: string, now = Date.now()): boolean {
  const loss = poolLosses.get(poolChat(botId, threadId));
  return loss !== undefined && loss.avoid && now - loss.at < POOL_AVOID_MS;
}

export function takePoolLoss(botId: string, threadId: string, now = Date.now()): boolean {
  const loss = poolLosses.get(poolChat(botId, threadId));
  if (!loss || loss.taken || now - loss.at > LOSS_FRESH_MS) return false;
  loss.taken = true;
  loss.avoid = !loss.memory;
  return true;
}

export function poolChosen(dataDir: string, botId: string): boolean {
  return poolChosenFrom(poolSetting(dataDir), botId);
}

export interface PoolSetting { enabled: boolean; bots?: string[]; skip?: string[] }

export function poolSetting(dataDir: string): PoolSetting {
  try {
    const pool = (JSON.parse(readFileSync(join(dataDir, REMOTE_ENGINES_FILE), "utf8")) as { pool?: { enabled?: unknown; bots?: unknown; skip?: unknown } }).pool;
    const ids = (list: unknown) => Array.isArray(list) ? list.filter((id): id is string => typeof id === "string") : undefined;
    const bots = ids(pool?.bots);
    const skip = ids(pool?.skip);
    return { enabled: pool?.enabled === true, ...(bots ? { bots } : {}), ...(skip?.length ? { skip } : {}) };
  } catch { return { enabled: false }; }
}

export function savePoolSetting(dataDir: string, setting: PoolSetting): PoolSetting {
  let saved: Record<string, unknown> = {};
  try { saved = JSON.parse(readFileSync(join(dataDir, REMOTE_ENGINES_FILE), "utf8")) as Record<string, unknown>; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error("The saved engine placement could not be read, so it was left unchanged."); }
  const pool = { enabled: setting.enabled, ...(setting.bots ? { bots: [...new Set(setting.bots)] } : {}), ...(setting.skip?.length ? { skip: [...new Set(setting.skip)] } : {}) };
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  writeFileAtomic(join(dataDir, REMOTE_ENGINES_FILE), `${JSON.stringify({ ...saved, pool }, null, 2)}\n`, { mode: 0o600 });
  return pool;
}

export function poolChosenFrom(setting: PoolSetting, botId: string): boolean {
  return setting.enabled && (!setting.bots || setting.bots.includes(botId)) && !setting.skip?.includes(botId);
}

export function poolFits(plan: ClaudeRemotePlan): boolean {
  return !plan.guestRuntime && plan.cli.name === CLAUDE_CLI && plan.launch.cli.startsWith(`${REMOTE_ENGINE_BASE}/cli/`) && !plan.launch.ephemeralCodexHome;
}

export function poolChat(botId: string, threadId: string): string {
  return `c${createHash("sha256").update(`${botId}\0${threadId}`).digest("hex").slice(0, 32)}`;
}

export interface PoolOpened { status: number; slot?: number; state?: string; refusal?: string; kept?: boolean; lastHost?: boolean }
export interface PoolService {
  open(chat: string, env: Record<string, string>, signal?: AbortSignal): Promise<PoolOpened>;
  close(chat: string): Promise<boolean>;
  stream(chat: string, signal?: AbortSignal, from?: number): Promise<WebSocket>;
}

export interface PoolHello { numbered: boolean; engine?: string; input: number; missed: number }
interface Attachment { hello: PoolHello; early: Array<[WebSocket.RawData, boolean]>; hold: (data: WebSocket.RawData, binary: boolean) => void }
const attachments = new WeakMap<WebSocket, Attachment>();
const LEGACY_HELLO: PoolHello = { numbered: false, input: 0, missed: 0 };
export const poolHello = (socket: WebSocket): PoolHello => attachments.get(socket)?.hello ?? LEGACY_HELLO;

export interface PoolStreamCounts { numbered: number; plain: number; reattached: number; duplicatesDropped: number; gaps: number; missedFrames: number; inputResent: number; lost: number }
const counts: PoolStreamCounts = { numbered: 0, plain: 0, reattached: 0, duplicatesDropped: 0, gaps: 0, missedFrames: 0, inputResent: 0, lost: 0 };
export const poolStreamCounts = (): PoolStreamCounts => ({ ...counts });

function helloFrom(frame: { numbered?: unknown; engine?: unknown; input?: unknown; missed?: unknown }): PoolHello {
  const count = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
  return { numbered: frame.numbered === true, ...(typeof frame.engine === "string" ? { engine: frame.engine } : {}), input: count(frame.input), missed: count(frame.missed) };
}

export class PoolNotWarm extends Error {}

export function poolService(): PoolService | null {
  const connection = computersConnection();
  if (!connection || (connection.source === "trial" && !savedTrial()?.included)) return null;
  const key = computersKey(connection);
  const base = `${connection.api.replace(/\/v1$/, "")}/v1/pool/engines`;
  const headers = { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "application/json" };
  return {
    async open(chat, env, signal) {
      const timeout = AbortSignal.timeout(OPEN_TIMEOUT_MS);
      const response = await fetch(base, { method: "POST", headers, body: JSON.stringify({ chat, command: [POOL_RELAY], env }), signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
      const body = await response.json().catch(() => null) as { engine?: { slot?: unknown; kept?: unknown }; state?: unknown; sticky?: unknown; error?: { code?: unknown; message?: unknown } } | null;
      const slot = typeof body?.engine?.slot === "number" ? body.engine.slot : undefined;
      return { status: response.status, slot, state: typeof body?.state === "string" ? body.state : undefined, kept: body?.engine?.kept === true, lastHost: body?.sticky === true,
        refusal: response.ok ? undefined : `${String(body?.error?.code ?? response.status)}: ${String(body?.error?.message ?? "the pool refused the engine")}` };
    },
    async close(chat) {
      try {
        const response = await fetch(`${base}/${chat}`, { method: "DELETE", headers, signal: AbortSignal.timeout(15_000) });
        await response.body?.cancel();
        return response.status === 200 || response.status === 404;
      } catch { return false; }
    },
    stream(chat, signal, from = 0) {
      const url = new URL(`${base}/${chat}/stream`);
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      url.searchParams.set("from", String(from));
      return attachPool(new WebSocket(url, { headers: { authorization: `Bearer ${key}` }, handshakeTimeout: 15_000, followRedirects: false, maxPayload: 16 * 1024 * 1024 }), signal);
    },
  };
}

export function attachPool(socket: WebSocket, signal?: AbortSignal): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", aborted);
      socket.off("message", first);
      if (!error) {
        if (attachment) socket.on("message", attachment.hold);
        return resolve(socket);
      }
      socket.terminate();
      reject(error);
    };
    let attachment: Attachment | undefined;
    const aborted = () => finish(new Error("The pool engine was no longer wanted."));
    const timer = setTimeout(() => finish(new Error("The pool engine stream did not attach in time.")), ATTACH_TIMEOUT_MS);
    const first = (data: WebSocket.RawData, binary: boolean) => {
      if (binary) return;
      let frame: { channel?: string; numbered?: unknown; engine?: unknown; input?: unknown; missed?: unknown };
      try { frame = JSON.parse(String(data)) as typeof frame; } catch { return; }
      if (frame.channel !== "attached") return;
      const early: Attachment["early"] = [];
      attachment = { hello: helloFrom(frame), early, hold: (more, isBinary) => { early.push([more, isBinary]); } };
      attachments.set(socket, attachment);
      finish();
    };
    signal?.addEventListener("abort", aborted, { once: true });
    socket.on("message", first);
    socket.once("unexpected-response", (_request, response) => {
      response.destroy();
      finish(response.statusCode === 404 ? new PoolNotWarm("The pool closed the engine before it attached.") : new Error(`The pool stream was refused (${response.statusCode}).`));
    });
    socket.once("error", () => finish(new Error("The pool stream could not be opened.")));
    socket.once("close", () => finish(new PoolNotWarm("The pool stream closed before it attached.")));
  });
}

export const POOL_REATTACH_TRIES = 3;
export const POOL_REATTACH_PAUSE_MS = 1_000;
export const POOL_ACK_BYTES = 256 * 1024;
export const POOL_INPUT_KEPT_BYTES = 96 * 1024 * 1024;

const numberBytes = (seq: number) => {
  const head = Buffer.alloc(8);
  head.writeBigUInt64BE(BigInt(seq));
  return head;
};

export function poolLink(first: WebSocket, stop: () => Promise<boolean>, timing: { pingMs: number; silentMs: number } = { pingMs: POOL_PING_MS, silentMs: POOL_SILENT_MS }, onLost?: (why: string, lastLine?: string) => void, reattach?: (from: number) => Promise<WebSocket>): PoolEngineLink {
  const link = new EventEmitter() as PoolEngineLink;
  let resting = false;
  let socket = first;
  let closed = false;
  let rejoining = false;
  const { numbered, engine } = poolHello(first);
  counts[numbered ? "numbered" : "plain"] += 1;
  const outbox: string[] = [];
  let received = 0;
  let confirmed = 0;
  let sinceConfirm = 0;
  let sent = 0;
  const unconfirmed: Array<{ seq: number; frame: Buffer }> = [];
  let unconfirmedBytes = 0;
  let partial: Buffer = Buffer.alloc(0);
  let heard = Date.now();
  let lastWords = "";
  const said = (text: string) => { lastWords = `${lastWords}${text}`.slice(-600); link.emit("diagnostic", text); };
  const waiting: string[] = [];
  const deliver = (line: string) => { if (link.listenerCount("line")) link.emit("line", line); else waiting.push(line); };
  link.on("newListener", (name) => { if (name === "line") queueMicrotask(() => { for (const line of waiting.splice(0)) link.emit("line", line); }); });
  const close = (why: string) => {
    if (closed) return;
    closed = true;
    clearInterval(beat);
    const lastLine = stopCause(lastWords);
    if (!CLEAN_CLOSES.includes(why)) {
      counts.lost += 1;
      onLost?.(why, lastLine || undefined);
    }
    try { socket.terminate(); } catch {}
    void stop().catch(() => false).then((stopped) => {
      if (stopped) deliver(POOL_EXIT_LINE);
      link.emit("close", why);
    });
  };
  const confirm = () => {
    if (!numbered || received <= confirmed || rejoining || socket.readyState !== socket.OPEN) return;
    try { socket.send(JSON.stringify({ channel: "ack", output: received })); } catch { return; }
    confirmed = received;
    sinceConfirm = 0;
  };
  const resume = (next: WebSocket): string | undefined => {
    const again = poolHello(next);
    if (numbered !== again.numbered || again.engine !== engine) return "the pool engine changed while its stream was away";
    if (again.missed > 0) {
      counts.missedFrames += again.missed;
      return `the pool no longer held ${again.missed} output frames`;
    }
    return undefined;
  };
  const rejoin = (from: WebSocket, why: string) => {
    if (closed || from !== socket || rejoining) return;
    if (!reattach) { close(why); return; }
    rejoining = true;
    void (async () => {
      for (let attempt = 1; attempt <= POOL_REATTACH_TRIES && !closed; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, POOL_REATTACH_PAUSE_MS * attempt));
        if (closed) return;
        let next: WebSocket;
        try { next = await reattach(received); } catch { continue; }
        if (closed) { next.terminate(); return; }
        const refused = resume(next);
        if (refused) {
          try { next.terminate(); } catch {}
          rejoining = false;
          close(refused);
          return;
        }
        socket = next;
        heard = Date.now();
        rejoining = false;
        counts.reattached += 1;
        wire(next);
        link.emit("diagnostic", `pool stream reattached after: ${why}\n`);
        if (numbered) {
          const through = poolHello(next).input;
          drop(through);
          for (const { frame } of unconfirmed) next.send(frame);
          counts.inputResent += unconfirmed.length;
          confirm();
        }
        for (const line of outbox.splice(0)) next.send(Buffer.from(`${line}\n`));
        if (resting) next.send(POOL_REST_FRAME);
        return;
      }
      rejoining = false;
      close(why);
    })();
  };
  const drop = (through: number) => {
    while (unconfirmed.length && unconfirmed[0]!.seq <= through) unconfirmedBytes -= unconfirmed.shift()!.frame.length;
  };
  const beat = setInterval(() => {
    if (rejoining) return;
    if (Date.now() - heard > timing.silentMs) {
      const quiet = socket;
      try { quiet.terminate(); } catch {}
      rejoin(quiet, "the pool stream went silent");
      return;
    }
    confirm();
    try { socket.ping(); } catch {}
  }, timing.pingMs);
  beat.unref?.();
  const hear = () => { heard = Date.now(); };
  const output = (channel: number | undefined, body: Buffer) => {
    if (channel === 2) { said(body.toString("utf8")); return; }
    partial = partial.length ? Buffer.concat([partial, body]) : body;
    let newline: number;
    while ((newline = partial.indexOf(10)) >= 0) {
      deliver(partial.subarray(0, newline).toString("utf8"));
      partial = partial.subarray(newline + 1);
    }
  };
  const onMessage = (from: WebSocket) => (data: WebSocket.RawData, binary: boolean) => {
    if (from !== socket || closed) return;
    hear();
    const bytes = Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
    if (!binary) {
      let frame: { channel?: string; code?: unknown; reason?: unknown; message?: unknown; input?: unknown };
      try { frame = JSON.parse(bytes.toString("utf8")); } catch { return; }
      if (frame.channel === "exit") close(`pool relay exited ${String(frame.code)}`);
      else if (frame.channel === "closed") close(`pool closed the engine: ${String(frame.reason)}`);
      else if (frame.channel === "error") said(String(frame.message ?? "pool stream error"));
      else if (frame.channel === "ack" && typeof frame.input === "number") drop(frame.input);
      return;
    }
    if (!numbered) { output(bytes[0], bytes.subarray(1)); return; }
    if (bytes.length < 9) return;
    const seq = Number(bytes.readBigUInt64BE(1));
    if (seq <= received) { counts.duplicatesDropped += 1; return; }
    if (seq !== received + 1) {
      counts.gaps += 1;
      close(`the pool stream skipped output frames ${received + 1} to ${seq - 1}`);
      return;
    }
    received = seq;
    sinceConfirm += bytes.length;
    output(bytes[0], bytes.subarray(9));
    if (sinceConfirm >= POOL_ACK_BYTES) confirm();
  };
  function wire(next: WebSocket): void {
    next.on("pong", hear);
    next.on("ping", hear);
    const handle = onMessage(next);
    const attachment = attachments.get(next);
    if (attachment) {
      next.off("message", attachment.hold);
      for (const [data, binary] of attachment.early.splice(0)) handle(data, binary);
    }
    next.on("message", handle);
    next.on("close", () => rejoin(next, "pool stream closed"));
    next.on("error", () => rejoin(next, "pool stream failed"));
  }
  wire(first);
  link.rest = (rests) => {
    if (rests === resting) return;
    resting = rests;
    if (closed || rejoining || socket.readyState !== socket.OPEN) return;
    try { socket.send(rests ? POOL_REST_FRAME : POOL_WAKE_FRAME); } catch {}
  };
  link.send = (line) => {
    if (closed) return;
    resting = false;
    if (!numbered) {
      if (rejoining || socket.readyState !== socket.OPEN) { outbox.push(line); return; }
      socket.send(Buffer.from(`${line}\n`));
      return;
    }
    sent += 1;
    const frame = Buffer.concat([numberBytes(sent), Buffer.from(`${line}\n`)]);
    unconfirmed.push({ seq: sent, frame });
    unconfirmedBytes += frame.length;
    if (unconfirmedBytes > POOL_INPUT_KEPT_BYTES) { close("the pool stopped confirming input"); return; }
    if (!rejoining && socket.readyState === socket.OPEN) socket.send(frame);
  };
  link.close = () => close("closed by the home");
  return link;
}

let packedRelay: { key: string; value: string } | null = null;
export function relayFiles(): string {
  const scripts = engineScripts();
  if (packedRelay?.key === scripts.dir) return packedRelay.value;
  const files = Object.fromEntries(scripts.files.map((file) => [file.name.replace(/\.js$/, ".mjs"), file.bytes.toString("base64")]));
  packedRelay = { key: scripts.dir, value: gzipSync(JSON.stringify(files)).toString("base64") };
  return packedRelay.value;
}

export interface PoolLayout { root: string; engineBase: string }
const POOL_LAYOUT: PoolLayout = { root: POOL_ROOT, engineBase: REMOTE_ENGINE_BASE };

export function poolLaunch(plan: ClaudeRemotePlan, slot: number, computerProxy: string, layout: PoolLayout = POOL_LAYOUT): void {
  const base = layout.engineBase;
  const scratch = `${layout.root}/slot-${slot}/tmp`;
  const testRoot = `${scratch}/m`;
  const engineBase = `${scratch}/e`;
  const launch = plan.launch;
  const rebase = (path: string) => path.startsWith(`${base}/`) ? `${engineBase}${path.slice(base.length)}` : path;
  const swap = (text: string) => text.split(computerProxy).join(`${scratch}/relay/engine-proxy.mjs`).split(`${base}/run/`).join(`${engineBase}/run/`);
  for (const name of readdirSync(plan.stagingDir)) {
    const file = join(plan.stagingDir, name);
    if (!statSync(file).isFile()) continue;
    const text = readFileSync(file, "utf8");
    const swapped = swap(text);
    if (swapped !== text) writeFileSync(file, swapped, { mode: 0o600 });
  }
  launch.homeCwd = plan.stagingDir;
  launch.socketPath = rebase(launch.socketPath);
  launch.stateFile = rebase(launch.stateFile);
  launch.lockFile = rebase(launch.lockFile);
  delete launch.workFolders;
  const promptAt = launch.args.indexOf("--append-system-prompt-file") + 1;
  const promptFile = promptAt > 0 ? launch.args[promptAt] : undefined;
  if (promptFile && promptFile.startsWith(`${plan.stagingDir}/`)) appendFileSync(promptFile, POOL_NOTE);
  const configDir = launch.roots.find((root) => root.id === "account")?.path;
  const projects = configDir ? `${testRoot}${configDir}/projects/${claudeProjectSlug(`${testRoot}${launch.cwd}`)}` : null;
  launch.roots = launch.roots.filter((root) => root.id !== "bot" && root.id !== "bot-workspace").map((root) => {
    if (root.id === "workspace") return { ...root, files: [], streamedTree: false };
    if (root.id === "session" && projects) return { ...root, remotePath: projects };
    if (root.id === "session-extra" && projects) return { ...root, remotePath: `${projects}/${basename(root.path)}` };
    return root;
  });
  launch.outputIds = launch.outputIds.filter((id) => launch.roots.some((root) => root.id === id) && id !== "workspace");
  launch.env = {
    ...launch.env,
    ...POOL_ENGINE_ENV,
    HOME: `${layout.root}/slot-${slot}/home`,
    TMPDIR: scratch,
    SHELL: `${POOL_SHELL_DIR}/bash`,
    PATH: `${POOL_SHELL_DIR}:${launch.env.PATH ?? "/usr/local/bin:/usr/bin:/bin"}`,
    BASH_DEFAULT_TIMEOUT_MS: String(POOL_COMMAND_MS),
    BASH_MAX_TIMEOUT_MS: String(POOL_COMMAND_MS),
  };
  mkdirSync(plan.stagingDir, { recursive: true, mode: 0o700 });
}

export const POOL_EARLY_KEPT_MS = 90_000;

interface EarlyOpen { at: number; pool: PoolService; opened: Promise<PoolOpened | null>; timer: ReturnType<typeof setTimeout> }

export function createEarlyPool(service: () => PoolService | null, now: () => number = Date.now, keptMs = POOL_EARLY_KEPT_MS) {
  const early = new Map<string, EarlyOpen>();
  const counts = { opened: 0, used: 0, unused: 0, failed: 0 };
  const drop = (chat: string, found: EarlyOpen) => {
    early.delete(chat);
    clearTimeout(found.timer);
    counts.unused += 1;
    void found.opened.then((answer) => { if (answer?.status === 201) void found.pool.close(chat); });
  };
  const start = (botId: string, threadId: string): boolean => {
    const chat = poolChat(botId, threadId);
    if (early.has(chat) || onPool(threadId)) return false;
    const pool = service();
    if (!pool) return false;
    const opened = pool.open(chat, { LATERDOG_ENGINE_FILES: relayFiles(), [POOL_KEEP_ENV]: "1" }).then(
      (answer) => { if (answer.status !== 201 || answer.slot === undefined) counts.failed += 1; return answer; },
      () => { counts.failed += 1; return null; });
    const found: EarlyOpen = { at: now(), pool, opened, timer: setTimeout(() => { if (early.get(chat) === found) drop(chat, found); }, keptMs) };
    found.timer.unref?.();
    early.set(chat, found);
    counts.opened += 1;
    return true;
  };
  const take = (chat: string, keep: boolean): Promise<PoolOpened | null> | null => {
    const found = early.get(chat);
    if (!found) return null;
    if (!keep || now() - found.at > keptMs) { drop(chat, found); return null; }
    early.delete(chat);
    clearTimeout(found.timer);
    counts.used += 1;
    return found.opened;
  };
  return { start, take, counts: () => ({ ...counts, waiting: early.size }) };
}

export const earlyPool = createEarlyPool(() => poolService());

export async function openOnPool(pool: PoolService, botId: string, plan: ClaudeRemotePlan, computerProxy: string, signal?: AbortSignal, layout: PoolLayout = POOL_LAYOUT, onLost?: (why: string, lastLine?: string) => void, early: Pick<ReturnType<typeof createEarlyPool>, "take"> = earlyPool): Promise<{ link: PoolEngineLink; state: string; slot: number; kept: boolean; lastHost: boolean }> {
  const chat = poolChat(botId, plan.threadId);
  const keep = plan.launch.roots.some((root) => root.id === "session" && root.transcript);
  const env = { LATERDOG_ENGINE_FILES: relayFiles(), ...(keep ? { [POOL_KEEP_ENV]: "1" } : {}) };
  const ahead = early.take(chat, keep);
  for (let attempt = 0; ; attempt++) {
    const started = attempt === 0 && ahead ? await ahead : null;
    let opened = started && (started.status === 200 || (started.status === 201 && started.slot !== undefined)) ? started : await pool.open(chat, env, signal);
    if (opened.status === 200) {
      await pool.close(chat);
      opened = await pool.open(chat, env, signal);
    }
    if (opened.status !== 201 || opened.slot === undefined) throw new Error(`The pool did not start a fresh engine (${opened.refusal ?? `${opened.status} ${opened.state ?? ""}`.trim()}).`);
    try {
      const socket = await pool.stream(chat, signal, 0);
      poolLaunch(plan, opened.slot, computerProxy, layout);
      return { link: poolLink(socket, () => pool.close(chat), undefined, onLost, (from) => pool.stream(chat, undefined, from)), state: opened.state ?? "cold", slot: opened.slot, kept: opened.kept === true, lastHost: opened.lastHost === true };
    } catch (error) {
      if (attempt === 0 && error instanceof PoolNotWarm && !signal?.aborted) continue;
      await pool.close(chat);
      throw error;
    }
  }
}

export async function keepSessionWithChat(botId: string, plan: ClaudeRemotePlan, kept: boolean, link: EngineLink): Promise<boolean> {
  const tail = sessionTail();
  const root = plan.launch.roots.find((entry) => entry.id === "session" && entry.transcript);
  const name = root?.files?.length === 1 ? root.files[0] : undefined;
  if (!tail || !root || !name) return false;
  link.once("close", () => { void tail.keep(botId, plan.threadId, name, join(root.path, name)); });
  if (kept) return false;
  const head = await tail.head(botId, plan.threadId, name);
  if (!head) return false;
  plan.launch.sessionFetch = { root: root.id, ...tail.fetchFor(botId, plan.threadId, name, head) };
  return true;
}

export function poolEngineOpener(computer: EngineOpener, dataDir: string, service: () => PoolService | null = poolService, makeFolder: (path: string) => Promise<void> = async () => {}): EngineOpener {
  const onComputer = async (botId: string, plan: ClaudeRemotePlan, signal?: AbortSignal) => {
    await makeFolder(plan.launch.cwd).catch(() => {});
    return computer.open(botId, plan, signal);
  };
  return {
    get proxyPath() { return computer.proxyPath; },
    get guestProvider() { return computer.guestProvider; },
    get remoteBase() { return computer.remoteBase; },
    openBudgetMs: computer.openBudgetMs,
    async open(botId, plan, signal) {
      if (!poolChosen(dataDir, botId) || !poolFits(plan)) return computer.open(botId, plan, signal);
      const who = `${botId.slice(0, 8)} ${plan.threadId.slice(0, 8)}`;
      const chat = { botId, threadId: plan.threadId };
      if (poolAvoided(botId, plan.threadId)) {
        notePlacement(dataDir, `[pool] ${who} uses the dog's computer: the pool lost this chat's engine in the last ${POOL_AVOID_MS / 60_000} minutes`);
        noteDiagnostic("pool.avoided", { ...chat, fields: { minutes: POOL_AVOID_MS / 60_000 } });
        return onComputer(botId, plan, signal);
      }
      const began = Date.now();
      let slot: number | null = null;
      try {
        const pool = service();
        if (!pool) throw new Error("this home has no computers service for the pool");
        const opened = await openOnPool(pool, botId, plan, computer.proxyPath, signal, POOL_LAYOUT, (why, lastLine) => {
          notePoolLoss(botId, plan.threadId, why);
          notePlacement(dataDir, `[pool] ${who} lost its pool engine (${lastLine ? `${why}: ${lastLine}` : why})`);
          noteDiagnostic("pool.lost", { ...chat, fields: { reason: why, slot }, ...(lastLine ? { note: lastLine.slice(-240) } : {}) });
        });
        slot = opened.slot;
        const fetchable = await keepSessionWithChat(botId, plan, opened.kept, opened.link);
        notePlacement(dataDir, `[pool] ${who} engine opened on pool slot ${opened.slot} in ${Date.now() - began} ms${opened.lastHost ? " on its last host" : ""}${opened.kept ? " with its folder kept there" : fetchable ? ", its session to come from the chat" : ""}`);
        poolThreads.set(plan.threadId, opened.link);
        opened.link.once("close", () => { if (poolThreads.get(plan.threadId) === opened.link) poolThreads.delete(plan.threadId); });
        return opened.link;
      } catch (error) {
        if (signal?.aborted) throw error;
        const why = error instanceof Error ? error.message : String(error);
        notePlacement(dataDir, `[pool] ${who} falls back to the dog's computer after ${Date.now() - began} ms: ${why}`);
        noteDiagnostic("pool.fallback", { ...chat, fields: { ms: Date.now() - began }, note: why.slice(0, 240) });
        return onComputer(botId, plan, signal);
      }
    },
  };
}
