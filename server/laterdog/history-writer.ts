import type { DatabaseSync } from "node:sqlite";
import { capabilitySecret, signCapabilitySync } from "./signed-capability-node.ts";
import {
  chatsAwaitingClear,
  clearCoverageOutside,
  coveredHistory,
  isCovered,
  localHistoryPage,
  localHistoryStats,
  localHistoryThreads,
  markCovered,
  mirrorObject,
  outboxHolds,
  outboxSize,
  pendingIds,
  settleOutbox,
  takeOutbox,
  type OutboxChat,
} from "./history-outbox-db.ts";
import { HISTORY_BATCH_BYTES, HISTORY_PAGE_MAX, HISTORY_ROUTE, MAX_HISTORY_MESSAGE_BYTES, historyIdOk, jsonBytes, type HistoryChange, type HistoryPage, type HistoryStats } from "../../shared/history-object.ts";

export const HISTORY_MODES = ["off", "shadow", "object-writer"] as const;
export type HistoryMode = (typeof HISTORY_MODES)[number];

const FLUSH_MS = 300;
const RECORD_FLUSH_MS = 25;
const RETRY_MS = [1_000, 2_000, 5_000, 10_000, 30_000] as const;
const CALL_MS = 20_000;
const TOKEN_MS = 10 * 60_000;
const FLUSH_CHATS = 48;
const FLUSH_MESSAGES = 200;
const PARALLEL = 16;
const RECONCILE_PAGE = 200;
const ENSURE_MS = 5_000;
const VERIFY_SLICE = 16;

export interface HistoryDatabase {
  read<T>(read: (database: DatabaseSync) => T): T;
  write<T>(write: (database: DatabaseSync) => T): T;
}

export interface HistoryWriterOptions {
  origin: string;
  home: string;
  bootstrapSecret: string;
  database: HistoryDatabase;
  keepOutbox(on: boolean): void;
  ownerOf(threadId: string): string | null;
  knownChats(): string[];
  filled?(threadId: string): void;
  mirrored?(threadId: string, rows: ReadonlyArray<{ json: string }>, leaf: string | null): void;
  checked?(threadId: string, stats: HistoryStats): void;
  localStats?(threadIds: string[]): Promise<Map<string, { count: number; bytes: number; leaf: string | null }>>;
  inScope?(threadId: string): boolean;
  mirrorReady?(): Promise<void>;
  mirrorRestoring?(): boolean;
  fetch?: typeof fetch;
  now?: () => number;
  log?: (line: string) => void;
}

export interface HistoryWriterState {
  mode: HistoryMode;
  outbox: number;
  sent: number;
  cleared: number;
  failures: number;
  oversized: number;
  missing: number;
  covered: number;
  reconciling: number;
  filled: number;
  pushed: number;
  mismatched: string[];
  lastError: string | null;
  pass: { started: number; finished: number | null; chats: number } | null;
  requeued: number;
  verify: { started: number; finished: number | null; chats: number; checked: number; repaired: number; failures: number } | null;
}

const DOG_CLAIM = /^[A-Za-z0-9_.:-]{1,128}$/;

export class HistoryWriter {
  private readonly options: HistoryWriterOptions;
  private readonly secret: Buffer;
  private readonly send: typeof fetch;
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  private readonly locked = new Map<string, Promise<boolean>>();
  private readonly sending = new Map<string, Promise<void>>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private flushing: Promise<void> | null = null;
  private passing: Promise<void> | null = null;
  private attempt = 0;
  private current: HistoryMode = "off";
  private readonly counts = { sent: 0, cleared: 0, failures: 0, oversized: 0, filled: 0, pushed: 0, requeued: 0, missing: 0 };
  private readonly mismatched = new Set<string>();
  private lastError: string | null = null;
  private pass: HistoryWriterState["pass"] = null;
  private verifying: HistoryWriterState["verify"] = null;

  constructor(options: HistoryWriterOptions) {
    this.options = options;
    this.secret = capabilitySecret(options.bootstrapSecret);
    this.send = options.fetch ?? fetch;
    this.now = options.now ?? Date.now;
    this.log = options.log ?? (() => {});
  }

  get mode(): HistoryMode {
    return this.current;
  }

  get objectIsRecord(): boolean {
    return this.current === "object-writer";
  }

  rescope(): void {
    this.options.database.write((db) => clearCoverageOutside(db, (threadId) => this.covers(threadId)));
    if (this.current !== "off") void this.reconcileAll(this.current === "object-writer" ? "record" : "copy");
  }

  setMode(mode: HistoryMode): void {
    const before = this.current;
    this.current = mode;
    this.options.keepOutbox(mode !== "off");
    if (mode === "off") {
      this.options.database.write((db) => clearCoverageOutside(db, () => false));
      if (before === "object-writer") void this.reconcileAll("reverse");
      return;
    }
    this.wake();
    if (before === mode) return;
    const pass = this.reconcileAll(mode === "object-writer" ? "record" : "copy");
    if (mode === "object-writer") void pass.then(() => this.verify()).catch(() => {});
  }

  state(): HistoryWriterState {
    const db = this.options.database;
    return {
      mode: this.current,
      outbox: db.read(outboxSize),
      ...this.counts,
      covered: db.read(coveredHistory).size,
      reconciling: this.locked.size,
      mismatched: [...this.mismatched].slice(0, 20),
      lastError: this.lastError,
      pass: this.pass,
      requeued: this.counts.requeued,
      verify: this.verifying,
    };
  }

  wake(backlog = false): void {
    if (this.current === "off" || this.timer || this.flushing) return;
    const delay = this.attempt ? RETRY_MS[Math.min(this.attempt - 1, RETRY_MS.length - 1)]! : backlog ? 0 : this.current === "object-writer" ? RECORD_FLUSH_MS : FLUSH_MS;
    this.timer = setTimeout(() => {
      this.timer = null;
      let moved = 0;
      this.flushing = this.flush().then((count) => { moved = count; }).finally(() => {
        this.flushing = null;
        if (this.current !== "off" && (moved > 0 || !this.restoring()) && this.options.database.read(outboxSize) > this.locked.size) this.wake(moved > 0);
      });
    }, delay);
    this.timer.unref?.();
  }

  async idle(): Promise<void> {
    for (let rounds = 0; rounds < 50; rounds += 1) {
      if (this.flushing) { await this.flushing; continue; }
      if (this.passing) { await this.passing; continue; }
      if (this.current === "off" || this.options.database.read(outboxSize) === 0) return;
      if (this.timer) clearTimeout(this.timer);
      this.timer = null;
      await this.flush();
      if (this.attempt) return;
    }
  }

  async settleChat(threadId: string): Promise<void> {
    for (let round = 0; round < 4 && this.current !== "off" && this.pendingFor(threadId); round += 1) {
      const held = this.locked.get(threadId) ?? this.sending.get(threadId);
      if (held) { await held.catch(() => false); continue; }
      const batch = this.options.database.read((db) => takeOutbox(db, 1, FLUSH_MESSAGES, new Set(), threadId, this.restoring()));
      if (!batch.some((chat) => chat.messages.length || chat.chat)) return;
      for (const chat of batch) await this.sendChat(chat);
    }
  }

  private restoring(): boolean {
    return this.options.mirrorRestoring?.() ?? false;
  }

  private covers(threadId: string): boolean {
    return historyIdOk(threadId) && (this.options.inScope?.(threadId) ?? true);
  }

  async ensureChat(threadId: string): Promise<void> {
    if (this.current !== "object-writer" || !this.covers(threadId)) return;
    if (this.options.database.read((database) => isCovered(database, threadId))) return;
    await Promise.race([
      this.reconcile(threadId, "record").catch(() => false),
      new Promise((resolve) => setTimeout(resolve, ENSURE_MS).unref?.()),
    ]);
  }

  async pageBefore(threadId: string, before: number | null, limit: number): Promise<HistoryPage> {
    return await this.call(threadId, { op: "before", before, limit: Math.min(limit, HISTORY_PAGE_MAX) }) as unknown as HistoryPage;
  }

  async pageAfter(threadId: string, after: number, limit: number): Promise<HistoryPage> {
    return await this.call(threadId, { op: "after", after, limit: Math.min(limit, HISTORY_PAGE_MAX) }) as unknown as HistoryPage;
  }

  async objectChat(threadId: string): Promise<{ rows: Array<{ id: string; at: number; json: string }>; leaf: string | null }> {
    const rows: Array<{ id: string; at: number; json: string }> = [];
    let after = 0;
    for (;;) {
      const page = await this.call(threadId, { op: "after", after, limit: HISTORY_PAGE_MAX }) as unknown as HistoryPage;
      rows.push(...page.rows);
      if (!page.more || !page.rows.length) return { rows, leaf: page.leaf };
      after = page.rows.at(-1)!.ord;
    }
  }

  localChat(threadId: string): { rows: Array<{ id: string; json: string }>; leaf: string | null; unsendable: number } {
    const rows: Array<{ id: string; json: string }> = [];
    let unsendable = 0;
    let after = Number.MIN_SAFE_INTEGER;
    for (;;) {
      const page = this.options.database.read((database) => localHistoryPage(database, threadId, after, RECONCILE_PAGE));
      if (!page.length) return { rows, leaf: this.localStats(threadId).leaf, unsendable };
      after = page.at(-1)!.rowid;
      for (const row of page) {
        if (sendable(row)) rows.push({ id: row.id, json: row.json });
        else unsendable += 1;
      }
    }
  }

  pendingFor(threadId: string): boolean {
    return this.options.database.read((database) => outboxHolds(database, threadId));
  }

  async objectStats(threadId: string): Promise<HistoryStats> {
    return await this.call(threadId, { op: "stats" }) as unknown as HistoryStats;
  }

  private async flush(): Promise<number> {
    if (this.current === "off") return 0;
    const batch = this.options.database.read((db) => takeOutbox(db, FLUSH_CHATS, FLUSH_MESSAGES, new Set([...this.locked.keys(), ...this.sending.keys()]), undefined, this.restoring()))
      .filter((chat) => chat.messages.length || chat.chat);
    let failed = false;
    for (let i = 0; i < batch.length; i += PARALLEL) {
      const results = await Promise.allSettled(batch.slice(i, i + PARALLEL).map((chat) => this.sendChat(chat)));
      for (const result of results) {
        if (result.status === "rejected") {
          failed = true;
          this.counts.failures += 1;
          this.lastError = (result.reason as Error).message;
        }
      }
    }
    this.attempt = failed ? this.attempt + 1 : 0;
    if (failed && this.attempt === 1) this.log(`[history] outbox send failed, retrying: ${this.lastError}`);
    return batch.length;
  }

  private sendChat(chat: OutboxChat): Promise<void> {
    const held = this.sending.get(chat.threadId);
    if (held) return held;
    const run = this.flushChat(chat).finally(() => this.sending.delete(chat.threadId));
    this.sending.set(chat.threadId, run);
    return run;
  }

  private async flushChat(chat: OutboxChat): Promise<void> {
    if (!this.covers(chat.threadId)) {
      this.options.database.write((db) => settleOutbox(db, chat));
      return;
    }
    if (chat.chat?.cleared) {
      await this.call(chat.threadId, { op: "clear" });
      this.counts.cleared += 1;
    }
    const changes: HistoryChange[] = [];
    for (const message of chat.messages) {
      if (!historyIdOk(message.id)) continue;
      if (message.json === null) this.counts.missing += 1;
      else if (jsonBytes(message.json) > MAX_HISTORY_MESSAGE_BYTES) this.counts.oversized += 1;
      else changes.push({ op: "put", id: message.id, at: message.at, json: message.json });
    }
    const leaf = chat.chat && !chat.chat.cleared ? { id: chat.chat.leaf } : undefined;
    await this.sendChanges(chat.threadId, changes, leaf);
    this.counts.sent += changes.length;
    this.options.database.write((db) => settleOutbox(db, chat));
  }

  private async sendChanges(threadId: string, changes: HistoryChange[], leaf?: { id: string | null }): Promise<void> {
    let part: HistoryChange[] = [];
    let bytes = 0;
    for (const change of changes) {
      const size = change.op === "put" ? jsonBytes(change.json) + 200 : 200;
      if (part.length && bytes + size > HISTORY_BATCH_BYTES) {
        await this.call(threadId, { op: "write", changes: part });
        part = [];
        bytes = 0;
      }
      part.push(change);
      bytes += size;
    }
    if (part.length || leaf) await this.call(threadId, { op: "write", changes: part, ...(leaf ? { leaf } : {}) });
  }

  async reconcileAll(kind: "copy" | "record" | "reverse"): Promise<void> {
    if (this.passing) return this.passing;
    this.passing = (async () => {
      await this.options.mirrorReady?.();
      const db = this.options.database;
      const covered = db.read(coveredHistory);
      const clearing = db.read(chatsAwaitingClear);
      const chats = [...new Set([...this.options.knownChats(), ...db.read(localHistoryThreads)])]
        .filter((id) => this.covers(id) && !clearing.has(id) && (kind === "reverse" || !covered.has(id)));
      this.pass = { started: this.now(), finished: null, chats: chats.length };
      this.log(`[history] ${kind} pass over ${chats.length} chat(s)`);
      let next = 0;
      const worker = async () => {
        while (next < chats.length && (this.current !== "off" || kind === "reverse")) {
          const threadId = chats[next++]!;
          await this.reconcile(threadId, kind).catch((error) => {
            this.counts.failures += 1;
            this.lastError = (error as Error).message;
            this.mismatched.add(threadId);
          });
          await new Promise((resolve) => setImmediate(resolve));
        }
      };
      await Promise.all(Array.from({ length: PARALLEL }, worker));
      this.pass = { ...this.pass, finished: this.now() };
      this.log(`[history] ${kind} pass done: ${this.counts.pushed} pushed, ${this.counts.filled} filled, ${this.mismatched.size} mismatched`);
      if (kind === "reverse" && this.current === "off") this.options.keepOutbox(false);
    })().finally(() => { this.passing = null; });
    return this.passing;
  }

  async verify(): Promise<void> {
    if (this.current !== "object-writer") return;
    await this.options.mirrorReady?.();
    await this.idle();
    const chats = [...this.options.database.read(coveredHistory).keys()].filter((id) => this.covers(id));
    const state = { started: this.now(), finished: null as number | null, chats: chats.length, checked: 0, repaired: 0, failures: 0 };
    this.verifying = state;
    this.log(`[history] checking ${chats.length} chat(s) against their chat objects`);
    for (let start = 0; start < chats.length && this.current === "object-writer"; start += VERIFY_SLICE) {
      const slice = chats.slice(start, start + VERIFY_SLICE);
      const local = this.options.localStats ? await this.options.localStats(slice).catch(() => null) : null;
      await Promise.all(slice.map(async (threadId) => {
        try {
          const remote = await this.objectStats(threadId);
          this.options.checked?.(threadId, remote);
          const mine = local?.get(threadId) ?? this.localStats(threadId);
          state.checked += 1;
          if (remote.count === mine.count && remote.bytes === mine.bytes && remote.leaf === mine.leaf) return;
          if (this.pendingFor(threadId)) return;
          if (await this.reconcile(threadId, "record")) state.repaired += 1;
        } catch (error) {
          state.failures += 1;
          this.lastError = (error as Error).message;
        }
      }));
      await new Promise((resolve) => setImmediate(resolve));
    }
    state.finished = this.now();
    this.log(`[history] checked ${state.checked} chat(s): ${state.repaired} brought back from their chat objects, ${state.failures} failed`);
  }

  reconcile(threadId: string, kind: "copy" | "record" | "reverse"): Promise<boolean> {
    const held = this.locked.get(threadId);
    if (held) return held;
    const run = this.reconcileChat(threadId, kind).finally(() => {
      this.locked.delete(threadId);
      this.wake();
    });
    this.locked.set(threadId, run);
    return run;
  }

  private async reconcileChat(threadId: string, kind: "copy" | "record" | "reverse"): Promise<boolean> {
    await this.options.mirrorReady?.();
    await this.sending.get(threadId)?.catch(() => {});
    const db = this.options.database;
    const remote = await this.objectStats(threadId);
    let rows = remote.count > 0 ? await this.objectRows(threadId) : [];
    if (this.matches(threadId, rows)) return this.covered(threadId, this.localStats(threadId));
    const record = kind !== "copy" && db.read((database) => isCovered(database, threadId));
    if (kind !== "copy" && rows.length) {
      const result = db.write((database) => mirrorObject(database, threadId, rows, remote.leaf, { objectOrder: record }));
      this.counts.filled += result.added + result.replaced;
      const changed = result.added || result.replaced || result.rewritten;
      if (changed) this.options.filled?.(threadId);
      this.options.mirrored?.(threadId, changed ? rows : [], this.localStats(threadId).leaf);
      if (result.requeued) {
        this.counts.requeued += result.requeued;
        this.log(`[history] ${threadId}: ${result.requeued} message(s) its chat object never got are sent again`);
        for (const chat of db.read((database) => takeOutbox(database, 1, FLUSH_MESSAGES, new Set(), threadId))) await this.flushChat(chat);
        rows = await this.objectRows(threadId);
        db.write((database) => mirrorObject(database, threadId, rows, remote.leaf, { objectOrder: record }));
      }
      if (this.matches(threadId, rows)) return this.covered(threadId, this.localStats(threadId));
    }
    if (kind === "reverse" || record) {
      this.mismatched.add(threadId);
      return false;
    }
    await this.call(threadId, { op: "clear" });
    let after = Number.MIN_SAFE_INTEGER;
    for (;;) {
      const page = db.read((database) => localHistoryPage(database, threadId, after, RECONCILE_PAGE));
      if (!page.length) break;
      after = page.at(-1)!.rowid;
      const changes = page.filter(sendable).map((row): HistoryChange => ({ op: "put", id: row.id, at: row.at, json: row.json }));
      this.counts.oversized += page.length - changes.length;
      await this.sendChanges(threadId, changes);
      this.counts.pushed += changes.length;
    }
    await this.call(threadId, { op: "write", changes: [], leaf: { id: this.localStats(threadId).leaf } });
    rows = await this.objectRows(threadId);
    if (this.matches(threadId, rows)) return this.covered(threadId, this.localStats(threadId));
    this.mismatched.add(threadId);
    return false;
  }

  private localStats(threadId: string) {
    return this.options.database.read((database) => localHistoryStats(database, threadId));
  }

  private matches(threadId: string, rows: ReadonlyArray<{ id: string; json: string }>): boolean {
    let index = 0;
    let after = Number.MIN_SAFE_INTEGER;
    const pending = this.options.database.read((database) => pendingIds(database, threadId));
    for (;;) {
      const page = this.options.database.read((database) => localHistoryPage(database, threadId, after, RECONCILE_PAGE));
      if (!page.length) return index === rows.length;
      after = page.at(-1)!.rowid;
      for (const row of page) {
        if (!sendable(row)) continue;
        if (pending.has(row.id)) {
          if (rows[index]?.id === row.id) index += 1;
          continue;
        }
        const remote = rows[index++];
        if (!remote || remote.id !== row.id || remote.json !== row.json) return false;
      }
    }
  }

  private covered(threadId: string, stats: { count: number; bytes: number }): boolean {
    this.mismatched.delete(threadId);
    if (this.current !== "off") this.options.database.write((database) => markCovered(database, threadId, stats, this.now()));
    return true;
  }

  private async objectRows(threadId: string): Promise<Array<{ id: string; at: number; json: string }>> {
    return (await this.objectChat(threadId)).rows;
  }

  private async call(threadId: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const at = this.now();
    const owner = this.options.ownerOf(threadId);
    const dog = owner && DOG_CLAIM.test(owner) ? owner : "home";
    const token = signCapabilitySync(this.secret, { home: this.options.home, dog, chat: threadId, generation: "history", kind: "turns", issuedAt: at, expiresAt: at + TOKEN_MS });
    const response = await this.send(`${this.options.origin}${HISTORY_ROUTE}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(CALL_MS),
    });
    if (!response.ok) throw new Error(`history ${String(body.op)} answered ${response.status}`);
    return await response.json() as Record<string, unknown>;
  }
}

function sendable(row: { id: string; json: string }): boolean {
  return historyIdOk(row.id) && jsonBytes(row.json) <= MAX_HISTORY_MESSAGE_BYTES;
}

