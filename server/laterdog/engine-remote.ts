import type { EngineWorkFolder } from "./engine-folder-sync.ts";
import { nativeFolderToolOn } from "./folder-tool.ts";
import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { createInterface } from "node:readline";
import { ENGINE_FRAME_BYTES, ENGINE_WINDOW_BYTES, EngineFileReceiver, sameEngineFile, streamedTree, workspaceRecovery, decodeEngineChunk, encodeEngineChunk, wireBytes, engineFileChunks, engineFileKey, inventoryWork, runFileWork, transcriptPrefixWork, fileHash, selectEngineTranscript, selectedTranscript, type EngineFile, type EngineFileRoot } from "./engine-files.ts";
import { byteFrames, inputPieces, type ByteFrame } from "./engine-input.ts";
import { createHash } from "node:crypto";
import { inProcessProxy, type ProxyHandle } from "./in-process-proxies.ts";
import { answerHook, hookBudget, laterdogHookTarget } from "../hooks/hook-answer.ts";
import { EngineStartTimeline } from "./engine-start-timeline.ts";
import { ATTACHMENT_ROOT, attachmentNames, attachmentRoot, placeAttachments } from "./engine-attachments.ts";
import { noteFolderBusy } from "./folder-busy-diagnostics.ts";
import { noteFolderStuck } from "./folder-stuck-diagnostics.ts";

export interface EngineLink extends EventEmitter {
  opening?: boolean;
  send(line: string): void;
  close(): void;
}

export function commandLink(command: string, args: string[], env?: NodeJS.ProcessEnv): EngineLink {
  const link = new EventEmitter() as EngineLink;
  const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], env: env ?? process.env });
  let closed = false;
  const close = (why: string) => { if (closed) return; closed = true; link.emit("close", why); };
  createInterface({ input: child.stdout }).on("line", (line) => link.emit("line", line));
  child.stderr.on("data", (bytes) => link.emit("diagnostic", String(bytes)));
  child.on("error", () => close("relay could not start"));
  child.on("close", () => close("relay ended"));
  child.stdin.on("error", () => close("relay input closed"));
  link.send = (line) => { if (!closed) child.stdin.write(`${line}\n`); };
  link.close = () => { try { child.stdin.end(); } catch {} setTimeout(() => { try { child.kill("SIGKILL"); } catch {} }, 5_000).unref(); };
  return link;
}

export interface StdioSpec { command: string; args?: string[]; env?: Record<string, string> }
export interface PushedFile { root: string; path: string; bytes: Buffer; mode: number }

export interface RemoteLaunch {
  cli: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  roots: EngineFileRoot[];
  outputIds: string[];
  workFolders?: EngineWorkFolder[];
  pushes?: () => PushedFile[];
  pushEveryMs?: number;
  requireCompleteCheckpoint?: boolean;
  bestEffortRoots?: readonly string[];
  acknowledgedInput?: boolean;
  ephemeralCodexHome?: string;
  mcp: Record<string, StdioSpec>;
  hooks: string[];
  hookEnv: Record<string, string>;
  proxyEnv?: Record<string, string>;
  homeCwd?: string;
  socketPath: string;
  stateFile: string;
  lockFile: string;
  sessionFetch?: KeptSessionFetch;
  attachments?: string;
}

export interface KeptSessionFetch {
  root: string;
  path: string;
  size: number;
  hash: string;
  url: (from: number) => string;
  token: string;
}

export class NotDispatched extends Error {
  readonly refused?: string;
  readonly noFallback: boolean;
  constructor(message: string, refused?: string, noFallback = false) {
    super(message);
    this.refused = refused;
    this.noFallback = noFallback;
  }
}

const HANDSHAKE_MS = 30_000;
const latin1 = (text: string) => Buffer.from(text, "utf8").toString("latin1");
const SYNC_REPLY_MS = 10 * 60_000;
const PUSH_EVERY_MS = 30_000;
const WORKING_NOTE_MS = 500;

type Pending = { resolve: (body: any) => void; reject: (error: Error) => void };

export class RemoteSession extends EventEmitter {
  #link: EngineLink;
  #launch: RemoteLaunch;
  #pending = new Map<number, Pending>();
  #sequence = 0;
  #ready: Promise<void>;
  #incoming: Promise<void> = Promise.resolve();
  #written: Promise<void> = Promise.resolve();
  #fileAbort = new AbortController();
  #relayHearsWork = false;
  #deflate = false;
  #workSaidAt = 0;
  #onFileProgress = () => {
    const now = Date.now();
    this.checkpointProgressAt = now;
    if (!this.#relayHearsWork || this.#closed || now - this.#workSaidAt < WORKING_NOTE_MS) return;
    this.#workSaidAt = now;
    this.#send({ type: "working" });
  };
  #closed = false;
  #launchSent = false;
  #started = false;
  #exited = false;
  exitConfirmed = false;
  checkpointProgressAt = 0;
  #receiver: EngineFileReceiver | null = null;
  #skipping = false;
  #fileError: string | null = null;
  #filePath = "";
  #fileRoot = "";
  #pendingFileBytes = 0;
  #inventory: { resident: EngineFile[]; previous: EngineFile[] } | null = null;
  #proxies = new Map<string, ProxyHandle>();
  #pushed = new Map<string, string>();
  #pushTimer: NodeJS.Timeout | null = null;
  #placedAttachments: string | null = null;
  #attached = new Map<string, EngineFile>();
  #carrying = 0;
  #carryTurn: Promise<unknown> = Promise.resolve();
  #queuedWrites = 0;
  conflicts: string[] = [];
  #requiredConflicts: string[] = [];
  #bestEffortConflicts: string[] = [];

  constructor(link: EngineLink, launch: RemoteLaunch) {
    super();
    this.#link = link;
    this.#launch = launch;
    this.#ready = new Promise<void>((resolve, reject) => {
      let timer: NodeJS.Timeout | null = null;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        timer = null;
        link.off("open", arm);
        this.off("relay-ready", onReady);
        link.off("close", onClosed);
      };
      const arm = () => {
        timer = setTimeout(() => {
          cleanup();
          reject(new NotDispatched("The cloud computer's engine relay did not answer."));
        }, HANDSHAKE_MS);
      };
      const onReady = () => { cleanup(); resolve(); };
      const onClosed = (why: string) => {
        cleanup();
        reject(new NotDispatched(link.opening && why ? why : "The cloud computer's engine relay closed before it was ready."));
      };
      if (link.opening) link.once("open", arm); else arm();
      this.once("relay-ready", onReady);
      link.once("close", onClosed);
    });
    this.#ready.catch(() => {});
    link.on("line", (line: string) => {
      this.#incoming = this.#incoming.then(() => this.#line(line)).catch(() => { this.#lost("invalid engine transfer"); this.#link.close(); });
    });
    link.on("diagnostic", (text: string) => { noteFolderStuck(text); this.emit("diagnostic", text); });
    link.on("close", (why: string) => { this.#fileAbort.abort(); void this.#incoming.then(() => this.#lost(why)); });
  }

  get started(): boolean { return this.#started; }

  #send(frame: unknown): void { this.#link.send(JSON.stringify(frame)); }
  #request(frame: Record<string, unknown>, timeoutMs: number, trackCheckpoint = false): Promise<any> {
    if (this.#closed) return Promise.reject(new Error("The cloud computer connection is closed."));
    const id = ++this.#sequence;
    const began = Date.now();
    return new Promise((resolve, reject) => {
      const expire = () => {
        const remaining = trackCheckpoint ? Math.max(began, this.checkpointProgressAt) + timeoutMs - Date.now() : 0;
        if (remaining > 0) { timer = setTimeout(expire, remaining); return; }
        this.#pending.delete(id);
        reject(new Error(`The engine relay did not answer ${String(frame.type)}.`));
      };
      let timer = setTimeout(expire, timeoutMs);
      this.#pending.set(id, { resolve: (body) => { clearTimeout(timer); resolve(body); }, reject: (error) => { clearTimeout(timer); reject(error); } });
      this.#send({ ...frame, id });
    });
  }
  #sendFile(root: string, path: string, bytes: Buffer, mode: number): void {
    const hash = createHash("sha256").update(bytes).digest("hex");
    this.#send({ type: "file_begin", file: { root, path, hash, size: bytes.length, mode } });
    for (let offset = 0; offset < bytes.length; offset += ENGINE_FRAME_BYTES) this.#send({ type: "file_chunk", data: bytes.subarray(offset, offset + ENGINE_FRAME_BYTES).toString("base64") });
    this.#send({ type: "file_end" });
  }
  readonly sent = { files: 0, bytes: 0, wire: 0 };
  readonly fetched = { files: 0, bytes: 0, refused: 0 };

  async #fetchKept(file: EngineFile, prefix: { size: number; hash: string } | undefined): Promise<boolean> {
    const kept = this.#launch.sessionFetch;
    if (!kept || kept.root !== file.root || kept.path !== file.path || kept.size !== file.size || kept.hash !== file.hash) return false;
    const from = prefix?.size ?? 0;
    const reply = await this.#request({ type: "file_fetch", prefix, file, url: kept.url(from), token: kept.token }, SYNC_REPLY_MS, true).catch(() => null);
    if (!reply?.fetched) {
      this.fetched.refused += 1;
      return false;
    }
    this.fetched.files += 1;
    this.fetched.bytes += file.size - from;
    this.#onFileProgress();
    return true;
  }

  async #sendWorkingFile(root: EngineFileRoot, file: EngineFile, before?: EngineFile): Promise<void> {
    const prefix = await runFileWork(transcriptPrefixWork(root, file, before), this.#fileAbort.signal);
    if (selectedTranscript(root, file.path) && await this.#fetchKept(file, prefix)) return;
    this.sent.files += 1;
    this.sent.bytes += file.size - (prefix?.size ?? 0);
    const begin = { type: "file_begin", prefix, file: { ...file, mode: root.readOnly ? (file.mode & 0o444) | 0o400 : file.mode } };
    this.#pendingFileBytes += 256 + Buffer.byteLength(file.path);
    if (selectedTranscript(root, file.path) || (streamedTree(root) && file.size >= 8 * ENGINE_WINDOW_BYTES)) {
      const reply = await this.#request(begin, SYNC_REPLY_MS);
      if (!reply?.accepted) throw new Error(reply?.error ?? "The computer could not accept its native transcript");
    } else this.#send(begin);
    for (const bytes of engineFileChunks(root, file.path, ENGINE_FRAME_BYTES, prefix?.size, file.size)) {
      const chunk = encodeEngineChunk(bytes, this.#deflate);
      this.#send({ type: "file_chunk", ...chunk });
      this.sent.wire += wireBytes(chunk);
      this.#pendingFileBytes += wireBytes(chunk);
      if (this.#pendingFileBytes >= ENGINE_WINDOW_BYTES) {
        await this.#request({ type: "file_window" }, HANDSHAKE_MS);
        this.#pendingFileBytes = 0;
        this.#onFileProgress();
      }
    }
    this.#send({ type: "file_end" });
    if (this.#pendingFileBytes >= ENGINE_WINDOW_BYTES) {
      await this.#request({ type: "file_window" }, HANDSHAKE_MS);
      this.#pendingFileBytes = 0;
    }
    this.#onFileProgress();
  }

  #pushScoped(remote: Map<string, string>, files = this.#launch.pushes?.() ?? []): void {
    for (const file of files) {
      const key = engineFileKey(file);
      const hash = createHash("sha256").update(file.bytes).digest("hex");
      if ((this.#pushed.get(key) ?? remote.get(key)) === hash) continue;
      this.#sendFile(file.root, file.path, file.bytes, file.mode);
      this.#pushed.set(key, hash);
    }
  }

  readonly startSteps: Array<[string, number]> = [];
  readonly timeline = new EngineStartTimeline();

  #step(name: string, since: number): number {
    const now = performance.now();
    this.startSteps.push([name, now - since]);
    return now;
  }

  async start(): Promise<void> {
    let mark = performance.now();
    await this.#ready;
    mark = this.#step("link", mark);
    const launch = this.#launch;
    if (launch.attachments && !launch.roots.some(root => root.id === ATTACHMENT_ROOT)) launch.roots = [...launch.roots, attachmentRoot(launch.attachments)];
    let configured: { files: EngineFile[]; trees?: string[]; refused?: string; attachments?: unknown; transcripts?: { root: string; path: string; before: EngineFile | null }[] };
    let home: EngineFile[];
    const pushedRoots = new Set(launch.roots.filter(root => root.pushOnly).map(root => root.id));
    const initialPush = launch.pushes?.() ?? [];
    for (const id of pushedRoots) {
      if (!initialPush.some(file => file.root === id)) throw new NotDispatched("The selected sign-in is unavailable on the home.");
    }
    try {
      home = await runFileWork(inventoryWork(launch.roots.filter((root) => !pushedRoots.has(root.id) && root.id !== ATTACHMENT_ROOT)), this.#fileAbort.signal, this.#onFileProgress);
    } catch (error) {
      throw new NotDispatched(`The working files cannot move to the cloud computer: ${(error as Error).message}`);
    }
    mark = this.#step("files listed", mark);
    try {
      this.#inventory = { resident: [], previous: [] };
      configured = await this.#request({ type: "configure", nativeFolders: nativeFolderToolOn(), deflate: this.#deflate, stateFile: launch.stateFile, lockFile: launch.lockFile, workFolders: launch.workFolders, ephemeralCodexHome: launch.ephemeralCodexHome, roots: launch.roots.map((root) => ({ ...root, writable: true })), outputIds: launch.outputIds, names: Object.keys(launch.mcp) }, SYNC_REPLY_MS, true);
    } catch (error) { throw new NotDispatched((error as Error).message); }
    if (configured.refused && configured.refused !== "busy") { noteFolderBusy(configured.refused); noteFolderStuck(configured.refused); throw new NotDispatched(configured.refused); }
    if (configured.refused === "busy") throw new NotDispatched("This chat's engine is still running on the cloud computer; it was not started a second time.", "busy", true);
    mark = this.#step("configured", mark);
    const received = this.#inventory;
    this.#inventory = null;
    const trees = launch.roots.filter(streamedTree);
    if (trees.some(root => !configured.trees?.includes(root.id))) throw new NotDispatched("The computer could not verify its working folder checkpoint.");
    for (const file of received.resident) configured.files.push(file);
    const attachments = launch.roots.find(root => root.id === ATTACHMENT_ROOT);
    if (attachments) {
      this.#placedAttachments = typeof configured.attachments === "string" && configured.attachments ? configured.attachments : attachments.path;
      for (const file of configured.files) if (file.root === ATTACHMENT_ROOT) this.#attached.set(file.path, file);
    }
    const remote = new Map(configured.files.map((file) => [engineFileKey(file), file]));
    const outputRoots = launch.roots.filter(root => launch.outputIds.includes(root.id));
    this.#receiver = new EngineFileReceiver(outputRoots, home.filter(file => launch.outputIds.includes(file.root)));
    for (const tree of trees) {
      const bestEffort = Boolean(launch.bestEffortRoots?.includes(tree.id));
      const skipped: string[] = [];
      let changes: ReturnType<typeof workspaceRecovery>;
      try {
        changes = workspaceRecovery(tree.id, home, configured.files, received.previous, bestEffort ? (path) => skipped.push(path) : undefined);
      } catch (error) {
        throw new NotDispatched((error as Error).message, "recover_workspace", true);
      }
      if (skipped.length) {
        const summary = skipped.slice(0, 3).join(", ");
        this.emit("diagnostic", `Kept newer home working files before launch: ${summary}\n`);
        this.emit("notice", `kept newer working folder files on the home before launch (${summary})`);
      }
      for (let i = 0; i < changes.length; i += 64) {
        const files = changes.slice(i, i + 64);
        let result: any;
        try {
          result = await this.#request({ type: "recover_workspace", files }, SYNC_REPLY_MS, true);
        } catch (error) {
          throw new NotDispatched((error as Error).message, "recover_workspace", true);
        }
        if (!result?.recovered || files.some(file => !sameEngineFile(this.#receiver!.baseline.get(engineFileKey(file)), file))) throw new NotDispatched("The computer's newer working files could not be recovered.", "recover_workspace", true);
      }
      if (changes.length) home = [...home.filter(file => file.root !== tree.id), ...[...this.#receiver.baseline.values()].filter(file => file.root === tree.id)];
    }
    for (const receipt of configured.transcripts ?? []) {
      const root = outputRoots.find(root => root.id === receipt.root);
      if (!root || !selectedTranscript(root, receipt.path)) throw new Error("Unexpected native transcript recovery path");
      const key = engineFileKey(receipt);
      const local = this.#receiver.baseline.get(key);
      const guest = remote.get(key);
      if (!guest || local?.hash === guest.hash || guest.hash === receipt.before?.hash) continue;
      const computerNewer = Boolean(local && local.size < guest.size && (await this.#request({ type: "transcript_prefix", root: root.id, path: receipt.path, size: local.size }, SYNC_REPLY_MS, true))?.hash === local.hash);
      if (local?.hash !== receipt.before?.hash && !computerNewer) {
        if (local && guest.size <= local.size && await runFileWork(fileHash(root, receipt.path, guest.size), this.#fileAbort.signal) === guest.hash) continue;
        const aside = await this.#request({ type: "set_aside_transcript", root: root.id, path: receipt.path, hash: guest.hash }, SYNC_REPLY_MS, true);
        if (typeof aside?.setAside !== "string") throw new Error("Native transcript changed on both the home and computer. Both copies were preserved.");
        remote.delete(key);
        this.emit("notice", `kept the computer's diverged copy of the conversation as ${aside.setAside.split("/").at(-1)}; the home's copy continues`);
        continue;
      }
      const recovery = await this.#request({ type: "recover_transcript", root: root.id, path: receipt.path, hash: guest.hash }, SYNC_REPLY_MS, true);
      if (!recovery?.recovered || this.#receiver.baseline.get(key)?.hash !== guest.hash) throw new Error("The newer computer transcript could not be recovered. Both copies were preserved.");
      home = home.filter(file => engineFileKey(file) !== key);
      home.push(guest);
    }
    const present = new Set(home.map(engineFileKey));
    try {
      for (const file of home) {
        const before = remote.get(engineFileKey(file));
        const root = launch.roots.find((entry) => entry.id === file.root)!;
        if (streamedTree(root) ? sameEngineFile(before, file) : before?.hash === file.hash) continue;
        await this.#sendWorkingFile(root, file, before);
      }
      for (const file of [...configured.files].reverse()) if (!present.has(engineFileKey(file)) && !pushedRoots.has(file.root) && file.root !== ATTACHMENT_ROOT) this.#send({ type: "file_remove", file });
      this.#pushScoped(new Map([...remote].map(([key, file]) => [key, file.hash])), initialPush);
      await this.#request({ type: "prepared" }, SYNC_REPLY_MS);
    } catch (error) { throw new NotDispatched((error as Error).message); }
    if (this.#closed) throw new NotDispatched("The cloud computer's connection closed before launch.");
    mark = this.#step(`${this.sent.files} files (${(this.sent.bytes / 1e6).toFixed(1)} MB${this.sent.wire < this.sent.bytes ? ` as ${(this.sent.wire / 1e6).toFixed(1)} MB` : ""}) sent${this.fetched.files ? `, ${(this.fetched.bytes / 1e6).toFixed(1)} MB fetched from the chat` : ""}`, mark);
    this.#launchSent = true;
    let body: any;
    try {
      body = await this.#request({ type: "launch", cli: launch.cli, args: launch.args, cwd: launch.cwd, env: launch.env,
        socketPath: launch.socketPath, stateFile: launch.stateFile, lockFile: launch.lockFile, ephemeralCodexHome: launch.ephemeralCodexHome }, HANDSHAKE_MS, true);
    } catch (error) {
      throw new Error(`The cloud computer did not confirm the engine started: ${(error as Error).message}`);
    }
    if (body?.refused === "spawn_failed") throw new NotDispatched("The engine could not start on the cloud computer.", "spawn_failed");
    if (body?.refused === "busy") throw new Error("This chat's engine is still running on the cloud computer; it was not started a second time.");
    if (!body?.started) throw new Error("The cloud computer gave an unexpected answer to the engine launch.");
    this.#step("launched", mark);
    this.timeline.launched();
    if (this.#exited) return;
    if (this.#closed || this.#fileAbort.signal.aborted) throw new Error("The connection to the cloud computer ended before the engine could be used.");
    this.#started = true;
    this.#pushTimer = setInterval(() => { if (this.#carrying === 0) this.#pushScoped(new Map()); }, launch.pushEveryMs ?? PUSH_EVERY_MS);
    this.#pushTimer.unref();
  }

  #sendBytes(type: ByteFrame["type"], bytes: Buffer, id?: string): void {
    for (const frame of byteFrames(type, bytes, id)) this.#send(frame);
  }

  write(bytes: Buffer): void {
    if (!this.#started || this.#closed) return;
    const managed = Boolean(this.#launch.workFolders?.length);
    const direct = !this.#launch.acknowledgedInput && !managed;
    const carry = this.#placedAttachments === null ? [] : attachmentNames(bytes.toString("latin1"), latin1(this.#launch.attachments!));
    if (direct && !carry.length && this.#queuedWrites === 0) { this.#sendBytes("stdin", bytes); return; }
    this.#queuedWrites += 1;
    this.#written = this.#written.then(async () => {
      if (managed) {
        let message;
        try { message = JSON.parse(bytes.toString()); } catch {}
        if (message?.type === "user" || message?.method === "turn/start" || message?.request?.op === "send" || message?.request?.op === "generate") {
          const receipt = await this.#request({type:"refresh_folders",nativeFolders:nativeFolderToolOn()},SYNC_REPLY_MS,true);
          if (!receipt?.ready) { noteFolderBusy(receipt?.error); noteFolderStuck(receipt?.error); throw new Error(receipt?.error ?? "The working folder could not be refreshed before the turn"); }
        }
      }
      const input = carry.length ? await this.#carryAttachments(bytes, carry) : bytes;
      if (direct) { this.#sendBytes("stdin", input); return; }
      for (const piece of inputPieces(input)) await this.#request({ type: "stdin", data: piece.toString("base64") }, SYNC_REPLY_MS);
    }).catch(error => { this.#lost(managed && error instanceof Error ? error.message : "engine input interrupted"); this.#link.close(); })
      .finally(() => { this.#queuedWrites -= 1; });
  }

  async #placedText(text: string): Promise<string> {
    if (this.#placedAttachments === null) return text;
    const names = attachmentNames(latin1(text), latin1(this.#launch.attachments!));
    return names.length ? (await this.#carryAttachments(Buffer.from(text), names)).toString() : text;
  }

  #carryAttachments(bytes: Buffer, names: string[]): Promise<Buffer> {
    this.#carrying += 1;
    const turn = this.#carryTurn.then(() => this.#carryNow(bytes, names));
    this.#carryTurn = turn.catch(() => {});
    return turn.finally(() => { this.#carrying -= 1; });
  }

  async #carryNow(bytes: Buffer, names: string[]): Promise<Buffer> {
    const root = this.#launch.roots.find(entry => entry.id === ATTACHMENT_ROOT)!;
    const carried: string[] = [];
    for (const name of names) {
      let file: EngineFile | undefined;
      try { [file] = await runFileWork(inventoryWork([{ ...root, files: [name] }]), this.#fileAbort.signal); } catch { continue; }
      if (!file) continue;
      if (this.#attached.get(name)?.hash !== file.hash) {
        const begun = await this.#request({ type: "file_begin", file: { ...file, mode: 0o444 } }, SYNC_REPLY_MS);
        if (!begun?.accepted) continue;
        let unacknowledged = 0;
        for (const part of engineFileChunks(root, name, ENGINE_FRAME_BYTES, 0, file.size)) {
          const chunk = encodeEngineChunk(part, this.#deflate);
          this.#send({ type: "file_chunk", ...chunk });
          this.sent.wire += wireBytes(chunk);
          unacknowledged += wireBytes(chunk);
          if (unacknowledged >= ENGINE_WINDOW_BYTES) { await this.#request({ type: "file_window" }, HANDSHAKE_MS); unacknowledged = 0; this.#onFileProgress(); }
        }
        this.#send({ type: "file_end" });
        await this.#request({ type: "file_window" }, HANDSHAKE_MS);
        this.sent.files += 1;
        this.sent.bytes += file.size;
        this.#attached.set(name, file);
      }
      carried.push(name);
    }
    return Buffer.from(placeAttachments(bytes.toString("latin1"), latin1(root.path), latin1(this.#placedAttachments!), carried), "latin1");
  }

  end(): void {
    void this.#written.then(() => { if (this.#started && !this.#closed) this.#send({ type: "end" }); });
  }
  stop(): void { if (!this.#closed) this.#send({ type: "stop" }); }
  close(): void { this.#link.close(); }
  async selectTranscript(id: string, name: string): Promise<boolean> {
    if (!this.#started) return false;
    const root = this.#receiver?.roots.get(id);
    selectEngineTranscript(root, name);
    const reply = await this.#request({ type: "select_transcript", root: id, path: name }, HANDSHAKE_MS);
    return reply?.selected === true;
  }

  checkpoint(): Promise<unknown> { return this.#request({ type: "checkpoint_request" }, SYNC_REPLY_MS, true); }

  async #line(line: string): Promise<void> {
    if (this.#closed) return;
    let frame: any;
    try { frame = JSON.parse(line); } catch { return; }
    switch (frame.type) {
      case "file_progress": this.#onFileProgress(); return;
      case "inventory_page": {
        if (!this.#inventory || (frame.kind !== "resident" && frame.kind !== "previous") || !Array.isArray(frame.files) || frame.files.length > 128) throw new Error("Unexpected engine inventory response");
        const files = frame.kind === "resident" ? this.#inventory.resident : this.#inventory.previous;
        files.push(...frame.files);
        this.#onFileProgress();
        return;
      }
      case "ready": this.#relayHearsWork = frame.working === true; this.#deflate = frame.deflate === true; this.emit("relay-ready"); return;
      case "reply": { const pending = this.#pending.get(frame.id); this.#pending.delete(frame.id); pending?.resolve(frame.body); return; }
      case "stdout": this.timeline.mark("first output"); this.emit("stdout", Buffer.from(frame.data, "base64")); return;
      case "stderr": this.emit("stderr", Buffer.from(frame.data, "base64")); return;
      case "native_error": this.emit("stderr", Buffer.from("The engine reported a process error on the cloud computer.\n")); return;
      case "native_exit": this.#exit(Number.isInteger(frame.code) ? frame.code : null, typeof frame.signal === "string" ? frame.signal : null); return;
      case "file_begin":
        this.#fileError = null;
        this.#filePath = String(frame.file?.path);
        this.#fileRoot = String(frame.file?.root ?? "");
        try { await runFileWork(this.#receiver!.beginWork(frame.file, frame.prefix), this.#fileAbort.signal, this.#onFileProgress); this.#skipping = false; }
        catch (error) { this.#skipping = true; this.#fileError = (error as Error).message; this.#recordConflict(this.#fileRoot, this.#filePath, this.#fileError); this.emit("conflict", this.#filePath, this.#fileError); }
        return;
      case "file_chunk": if (!this.#skipping) try { this.#receiver!.chunk(decodeEngineChunk(frame.data, frame.z)); this.#onFileProgress(); } catch (error) { this.#skipping = true; this.#receiver!.close(); this.#fileError = (error as Error).message; this.#recordConflict(this.#fileRoot, this.#filePath, this.#fileError); } return;
      case "file_end": if (!this.#skipping) try { await runFileWork(this.#receiver!.endWork(), this.#fileAbort.signal, this.#onFileProgress); } catch (error) { this.#fileError = (error as Error).message; this.#recordConflict(this.#fileRoot, this.#filePath, this.#fileError); } this.#skipping = false; return;
      case "file_abort": this.#receiver?.close(); this.#skipping = false; return;
      case "file_window": this.#send({ type: "ack", id: frame.id, ...(this.#fileError && frame.required ? { error: this.#fileError } : {}) }); return;
      case "file_remove": this.#fileError = null; try { await runFileWork(this.#receiver!.removeWork(frame.file), this.#fileAbort.signal, this.#onFileProgress); } catch (error) { this.#fileError = (error as Error).message; this.#recordConflict(String(frame.file?.root ?? ""), String(frame.file?.path), this.#fileError); } return;
      case "checkpoint":
        if (this.#launch.requireCompleteCheckpoint && this.#requiredConflicts.length) {
          this.emit("diagnostic", `The cloud computer's checkpoint could not be committed because files conflicted or failed to transfer: ${this.#requiredConflicts.slice(0, 3).map(conflict => conflict.slice(0, 240)).join("; ")}\n`);
          this.#lost("incomplete checkpoint");
          this.#link.close();
          return;
        }
        if (this.#bestEffortConflicts.length) {
          const summary = this.#bestEffortConflicts.slice(0, 3).map(conflict => conflict.slice(0, 240)).join("; ");
          this.#bestEffortConflicts = [];
          this.emit("diagnostic", `Kept newer home working files during checkpoint: ${summary}\n`);
          this.emit("notice", `kept newer working folder files on the home during checkpoint (${summary})`);
        }
        this.#receiver?.resetBudget();
        this.emit("checkpoint", frame.id);
        this.#send({ type: "ack", id: frame.id });
        return;
      case "proxy_open": this.timeline.toolServerOpened(); this.#openProxy(String(frame.id), String(frame.name)); return;
      case "proxy_stdin": this.#proxies.get(String(frame.id))?.write(Buffer.from(frame.data, "base64")); return;
      case "proxy_end": this.#proxies.get(String(frame.id))?.end(); return;
      case "proxy_close": { const proxy = this.#proxies.get(String(frame.id)); this.#proxies.delete(String(frame.id)); proxy?.kill(); return; }
      case "hook": void this.#runHook(String(frame.id), Number(frame.index) || 0, frame.payload); return;
      default: return;
    }
  }

  #recordConflict(root: string, path: string, message: string): void {
    const entry = `${path}: ${message}`;
    this.conflicts.push(entry);
    if (this.#launch.bestEffortRoots?.includes(root)) this.#bestEffortConflicts.push(entry);
    else this.#requiredConflicts.push(entry);
  }

  #openProxy(id: string, name: string): void {
    const spec = Object.hasOwn(this.#launch.mcp, name) ? this.#launch.mcp[name] : undefined;
    if (!spec) { this.#send({ type: "proxy_exit", id, code: 1 }); return; }
    const env = { ...(this.#launch.proxyEnv ?? this.#launch.hookEnv), ...spec.env };
    const served: ProxyHandle | null = inProcessProxy(spec, env, (bytes) => { if (!this.#closed) this.#sendBytes("proxy_stdout", bytes, id); }, (code) => {
      if (this.#proxies.get(id) === served) this.#proxies.delete(id);
      if (!this.#closed) this.#send({ type: "proxy_exit", id, code });
    });
    if (served) { this.#proxies.set(id, served); return; }
    const child = spawn(spec.command, spec.args ?? [], { cwd: this.#launch.homeCwd ?? this.#launch.cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    const handle: ProxyHandle = { write: (bytes) => { child.stdin?.write(bytes); }, end: () => { child.stdin?.end(); }, kill: () => { child.kill(); } };
    this.#proxies.set(id, handle);
    child.stdin.on("error", () => {});
    child.stdout.on("data", (bytes) => this.#sendBytes("proxy_stdout", Buffer.from(bytes), id));
    child.stderr.on("data", (bytes) => this.#sendBytes("proxy_stderr", Buffer.from(bytes), id));
    child.on("error", () => { this.#proxies.delete(id); this.#send({ type: "proxy_exit", id, code: 1 }); });
    child.on("close", (code) => { if (this.#proxies.get(id) === handle) this.#proxies.delete(id); if (!this.#closed) this.#send({ type: "proxy_exit", id, code: code ?? 1 }); });
  }

  async #runHook(id: string, index: number, payload: unknown): Promise<void> {
    const command = this.#launch.hooks[index];
    if (!command) { this.#send({ type: "hook_result", id, body: { stdout: "", code: 0 } }); return; }
    const target = laterdogHookTarget(command);
    if (target) {
      const env = this.#launch.hookEnv;
      const asked = performance.now();
      const answer = await answerHook({ ...target, payload, budgetMs: hookBudget(env), requireReply: env.LATERDOG_REQUIRE_HOOK_REPLY === "1" });
      this.timeline.hookAnswered(performance.now() - asked);
      const stdout = await this.#placedText(answer.stdout).catch(() => answer.stdout);
      if (!this.#closed) this.#send({ type: "hook_result", id, body: { stdout, stderr: "", code: answer.code } });
      return;
    }
    const child = spawn("/bin/sh", ["-c", command], { cwd: this.#launch.homeCwd ?? this.#launch.cwd, env: this.#launch.hookEnv, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = ""; let stderr = "";
    child.stdout.on("data", (bytes) => { if (stdout.length < 1024 * 1024) stdout += bytes; });
    child.stderr.on("data", (bytes) => { if (stderr.length < 64 * 1024) stderr += bytes; });
    child.stdin.on("error", () => {});
    child.stdin.end(JSON.stringify(payload));
    const timer = setTimeout(() => child.kill("SIGKILL"), 25_000);
    const code = await new Promise<number>((resolve) => { child.on("close", (value) => resolve(value ?? 0)); child.on("error", () => resolve(0)); });
    clearTimeout(timer);
    const placed = await this.#placedText(stdout).catch(() => stdout);
    if (!this.#closed) this.#send({ type: "hook_result", id, body: { stdout: placed, stderr, code } });
  }

  #exit(code: number | null, signal: string | null): void {
    if (this.#exited) return;
    this.#exited = true;
    this.exitConfirmed = true;
    this.emit("native-exit", code, signal);
    this.#teardown();
  }

  #lost(why: string): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#fileAbort.abort();
    this.emit("link-closed", why);
    for (const pending of this.#pending.values()) pending.reject(new Error(`The cloud computer connection ended (${why}).`));
    this.#pending.clear();
    if (this.#started && !this.#exited) {
      this.emit("stderr", Buffer.from("The connection to the cloud computer ended during this turn. The engine there was stopped, and the turn was not run again.\n"));
      this.#exited = true;
      this.emit("native-exit", 1, null);
    }
    this.#teardown();
  }

  #teardown(): void {
    if (this.#pushTimer) clearInterval(this.#pushTimer);
    this.#pushTimer = null;
    for (const proxy of this.#proxies.values()) proxy.kill();
    this.#proxies.clear();
    this.#receiver?.close();
  }

  get launchSent(): boolean { return this.#launchSent; }
}

export const RELAY_SELF_STOP_MS = 6_000;

export class EngineProcess extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  pid: number | undefined;
  notDispatched = false;
  placement: "pending" | "computer" | "home" = "pending";
  #endedAt: number | null = null;
  #local: ChildProcess | null = null;
  #remote: RemoteSession | null = null;
  #stopRequested = false;
  #closed: Promise<void>;
  #markClosed!: () => void;

  get preparationProgressAt(): number { return this.#remote?.checkpointProgressAt ?? 0; }
  get startTimeline(): EngineStartTimeline | null { return this.#remote?.timeline ?? null; }

  constructor(remote: RemoteSession, fallback?: () => ChildProcess, onPlaced?: (where: "computer" | "home", why?: string) => void) {
    super();
    this.#closed = new Promise((resolve) => { this.#markClosed = resolve; });
    this.stdin.on("error", () => {});
    this.stdin.pause();
    this.#remote = remote;
    remote.on("diagnostic", (text: string) => { if (!this.stderr.writableEnded) this.stderr.write(`[cloud computer] ${text}${text.endsWith("\n") ? "" : "\n"}`); });
    remote.on("stdout", (bytes: Buffer) => { if (!this.stdout.writableEnded) this.stdout.write(bytes); });
    remote.on("stderr", (bytes: Buffer) => { if (!this.stderr.writableEnded) this.stderr.write(bytes); });
    let earlyExit: { code: number | null; signal: NodeJS.Signals | null } | null = null;
    remote.once("native-exit", (code: number | null, signal: NodeJS.Signals | null) => {
      if (this.placement === "computer") this.#finish(code, signal);
      else earlyExit = { code, signal };
    });
    void remote.start().then(() => {
      this.placement = "computer";
      onPlaced?.("computer");
      if (earlyExit) { this.#finish(earlyExit.code, earlyExit.signal); return; }
      this.stdin.on("data", (bytes: Buffer) => remote.write(Buffer.from(bytes)));
      this.stdin.on("end", () => remote.end());
      this.stdin.resume();
      if (this.#stopRequested) remote.stop();
    }, (error: Error) => {
      if (error instanceof NotDispatched && !remote.launchSent || (error instanceof NotDispatched && error.refused === "spawn_failed")) {
        this.notDispatched = true;
        remote.close();
        this.#remote = null;
        if (this.#stopRequested) { if (fallback) this.placement = "home"; this.#finish(null, "SIGTERM"); return; }
        if (!fallback || error.noFallback) {
          this.placement = "computer";
          onPlaced?.("computer", error.message);
          this.stderr.write(`${error.message}\n`);
          this.#finish(1, null);
          return;
        }
        this.placement = "home";
        onPlaced?.("home", error.message);
        this.#startLocal(fallback);
        return;
      }
      this.placement = "computer";
      onPlaced?.("computer", error.message);
      remote.close();
      this.stderr.write(`${error.message}\n`);
      this.#finish(1, null);
    });
  }

  #startLocal(fallback: () => ChildProcess): void {
    let child: ChildProcess;
    try { child = fallback(); }
    catch (error) { queueMicrotask(() => { this.emit("error", error); this.#finish(null, null); }); return; }
    this.#local = child;
    this.pid = child.pid;
    child.stdout!.pipe(this.stdout);
    child.stderr!.pipe(this.stderr);
    child.on("error", (error) => this.emit("error", error));
    child.on("close", (code, signal) => this.#finish(code, signal));
    this.stdin.pipe(child.stdin!);
    this.stdin.resume();
  }

  #finish(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.exitCode !== null || this.signalCode !== null) return;
    this.#endedAt = Date.now();
    this.exitCode = code;
    this.signalCode = signal;
    if (code === null && signal === null) this.exitCode = 1;
    this.#remote?.close();
    const done = () => { this.emit("exit", this.exitCode, signal); this.emit("close", this.exitCode, signal); this.#markClosed(); };
    if (!this.stdout.writableEnded) this.stdout.end();
    if (!this.stderr.writableEnded) this.stderr.end();
    let pending = 2;
    const settle = () => { if (--pending === 0) setImmediate(done); };
    for (const stream of [this.stdout, this.stderr]) {
      let counted = false;
      const ended = () => { if (counted) return; counted = true; settle(); };
      if (stream.readableEnded || stream.destroyed) ended();
      else { stream.once("end", ended); stream.once("close", ended); if (stream.listenerCount("data") === 0 && !stream.readableFlowing) stream.resume(); }
    }
  }

  async selectTranscript(id: string, name: string): Promise<boolean> {
    return this.placement === "computer" && this.#remote !== null && this.#remote.selectTranscript(id, name);
  }

  async savedCheckpoint(): Promise<void> {
    if (this.placement === "computer" && this.#remote) await this.#remote.checkpoint();
  }

  #remoteGone(): boolean {
    return !this.#remote || this.#remote.exitConfirmed || !this.#remote.launchSent;
  }

  async #reclaimed(): Promise<boolean> {
    if (this.#remoteGone()) return true;
    const left = (this.#endedAt ?? Date.now()) + RELAY_SELF_STOP_MS - Date.now();
    if (left > 0) await new Promise<void>((resolve) => setTimeout(resolve, left).unref());
    return true;
  }

  async stopTree(timeoutMs: number, stopLocal: (child: ChildProcess, timeoutMs: number) => Promise<boolean>): Promise<boolean> {
    if (this.exitCode !== null || this.signalCode !== null) return this.#reclaimed();
    this.#stopRequested = true;
    if (this.#local) return stopLocal(this.#local, timeoutMs);
    if (this.#remote && !this.#remote.launchSent) {
      this.#remote.close();
      await Promise.race([this.#closed, new Promise<void>((resolve) => setTimeout(resolve, 6_000).unref())]);
      return this.exitCode !== null || this.signalCode !== null ? this.#reclaimed() : this.#remoteGone();
    }
    this.#remote?.stop();
    const stoppedAt = Date.now();
    const grace = Math.max(timeoutMs, 0) + 8_000;
    let ended = false;
    let remaining = grace;
    while (!ended && remaining > 0) {
      ended = await Promise.race([this.#closed.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), remaining).unref())]);
      const lastProgress = Math.max(stoppedAt, this.#remote?.checkpointProgressAt ?? 0);
      remaining = lastProgress + grace - Date.now();
    }
    if (!ended) {
      this.#remote?.close();
      await Promise.race([this.#closed, new Promise<void>((resolve) => setTimeout(resolve, 6_000).unref())]);
    }
    return this.exitCode !== null || this.signalCode !== null ? this.#reclaimed() : this.#remoteGone();
  }

  kill(): boolean { void this.stopTree(5_000, async (child) => child.kill("SIGTERM")); return true; }
}
