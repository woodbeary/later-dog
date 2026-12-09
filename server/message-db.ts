import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";

import { DATA_DIR } from "./config.ts";
import { peerProvenanceAuthor } from "./peer-provenance.ts";
import type { ResolvedSender, SteerQueueReason } from "../shared/wire.ts";
import type { Message } from "./store.ts";
import type { UsageTrigger } from "./usage-ledger.ts";
import { ReplyDiskReserve } from "./laterdog/reply-disk-reserve.ts";
import { rollbackQuietly } from "./laterdog/safe-rollback.ts";
import { ensureNativeRuns, deleteNativeRuns } from "./laterdog/native-run-store.ts";
import { ensureHistoryOutbox, noteHistoryChat, noteHistoryMessage, objectSendable } from "./laterdog/history-outbox-db.ts";
import { HOME_STATE_FILE, MESSAGES_WINDOW_FILE, ensureStateMeta, mergeWindow, messagesComeLater, moveStateBack, moveStateIn, noteWindowDrop, type MirrorPlace, type MovedRows, type WindowMerge } from "./laterdog/home-state-db.ts";
import type { IndexReads } from "./laterdog/chat-index-reads.ts";
import type { ChatIndex } from "./laterdog/chat-index.ts";
import { shownSlices } from "./laterdog/shown-slices.ts";
import { MessageSearchWorker, WITHIN_BUDGET, type ReadQuery } from "./message-search-worker.ts";
import { searchMessagesInDatabase, type SearchHit } from "./message-search-query.ts";
import { ftsQuery, rangeClause, type RecallRange, type SearchMode } from "../shared/search-index-query.ts";
export { recallMatchTerm, recallTerms, type RecallRange, type SearchMode } from "../shared/search-index-query.ts";
export type { SearchHit } from "./message-search-query.ts";

const DB_FILE = () => join(DATA_DIR, "messages.db");

const replyReserve = new ReplyDiskReserve();
let handle: DatabaseSync | null = null;
let handlePath: string | null = null;
let searchWorker: MessageSearchWorker | null = null;
let recallWorker: MessageSearchWorker | null = null;
let indexWorker: MessageSearchWorker | null = null;

export interface MessageWrites {
  message(threadId: string, id: string): void;
  chat(threadId: string): void;
  memory(botId: string, path: string): void;
}

export interface MessageRows {
  put(threadId: string, message: Message, json: string): void;
  leaf(threadId: string, leafId: string | null): void;
  drop(threadId: string): void;
}

let writes: MessageWrites | null = null;
let rowWatch: MessageRows | null = null;

export function watchMessageRows(next: MessageRows | null): void {
  rowWatch = next;
}

let indexReads: IndexReads | null = null;
let unsendableWrite: (() => void) | null = null;

export function watchUnsendableWrites(next: (() => void) | null): void {
  unsendableWrite = next;
}

function noteSendable(id: string, json: string): void {
  if (unsendableWrite && !objectSendable({ id, json })) unsendableWrite();
}

export function answerFromHomeIndex(next: IndexReads | null): void {
  indexReads = next;
}

const cardOf = (json: string): Message => JSON.parse(json) as Message;
const unanswered = (card: NonNullable<Message["card"]>) => (card as { answered?: unknown }).answered === undefined || (card as { answered?: unknown }).answered === null;
const flagged = (value: unknown) => value !== undefined && value !== null && value !== false && value !== 0;
let historyOutbox = false;

export function keepHistoryOutbox(on: boolean): void {
  historyOutbox = on;
}

export function watchMessageWrites(next: MessageWrites | null): void {
  writes = next;
}
let closingSearch: Promise<void> = Promise.resolve();

const STATE_FILE = () => join(DATA_DIR, HOME_STATE_FILE);
const WINDOW_FILE = () => join(DATA_DIR, MESSAGES_WINDOW_FILE);

let mirrorPlace: MirrorPlace = "messages";
let windowOpenedAt: number | null = null;
let windowWatch: ReturnType<typeof setInterval> | null = null;
let arrived: (() => void) | null = null;
let mirrorArrival: Promise<void> = Promise.resolve();
const homeState = {
  moved: null as MovedRows | null,
  merged: null as (WindowMerge & { at: number; windowMs: number }) | null,
  windowReads: 0,
  windowRefused: 0,
  windowFetched: 0,
  windowCallers: new Map<string, number>(),
  lastError: null as string | null,
};

export class HistoryMirrorRestoring extends Error {
  readonly status = 503;
}

export function messagesMirrorReady(): boolean {
  db();
  return mirrorPlace === "messages";
}

export function whenMessagesMirrorReady(): Promise<void> {
  db();
  return mirrorArrival;
}

export function homeStateStatus() {
  return {
    mirror: mirrorPlace,
    windowSince: windowOpenedAt,
    moved: homeState.moved,
    merged: homeState.merged,
    windowReads: homeState.windowReads,
    windowRefused: homeState.windowRefused,
    windowFetched: homeState.windowFetched,
    windowCallers: [...homeState.windowCallers].sort((a, b) => b[1] - a[1]).slice(0, 8),
    lastError: homeState.lastError,
  };
}

function callerKey(depth = 3): string {
  const names = (new Error().stack ?? "").split("\n").slice(3, 3 + depth + 2)
    .map((line) => /^\s*at (?:async )?([^\s(]+)/.exec(line)?.[1] ?? "?");
  return names.slice(0, depth).join(" < ").slice(0, 300) || "unknown";
}

function noteWindowRead(refused: boolean): void {
  if (refused) homeState.windowRefused += 1;
  else homeState.windowReads += 1;
  const key = callerKey(refused ? 7 : 3);
  if (homeState.windowCallers.size < 200 || homeState.windowCallers.has(key)) homeState.windowCallers.set(key, (homeState.windowCallers.get(key) ?? 0) + 1);
}

function mirrorForRead(): DatabaseSync {
  const database = db();
  if (mirrorPlace === "window") noteWindowRead(false);
  return database;
}

function watchForMessages(): void {
  if (windowWatch) return;
  mirrorArrival = new Promise<void>((resolve) => { arrived = resolve; });
  windowWatch = setInterval(() => {
    if (!existsSync(DB_FILE()) || transactionDepth > 0) return;
    try {
      takeArrivedMessages();
    } catch (error) {
      homeState.lastError = (error as Error).message;
    }
  }, 500);
  windowWatch.unref?.();
}

function takeArrivedMessages(): void {
  if (windowWatch) clearInterval(windowWatch);
  windowWatch = null;
  const since = windowOpenedAt;
  try {
    handle?.close();
  } catch {}
  handle = null;
  handlePath = null;
  db();
  if (homeState.merged && since !== null) homeState.merged.windowMs = Date.now() - since;
  windowOpenedAt = null;
  arrived?.();
  arrived = null;
}

function ensureMirrorTables(database: DatabaseSync): void {
  database.exec("PRAGMA mirror.journal_mode = WAL");
  database.exec("PRAGMA mirror.synchronous = NORMAL");
  database.exec(`
    CREATE TABLE IF NOT EXISTS mirror.messages (
      thread_id TEXT NOT NULL,
      id TEXT NOT NULL,
      at INTEGER NOT NULL,
      role TEXT NOT NULL,
      kind TEXT NOT NULL,
      text TEXT,
      json TEXT NOT NULL,
      PRIMARY KEY (thread_id, id)
    );
    CREATE INDEX IF NOT EXISTS mirror.messages_thread ON messages(thread_id);
    CREATE INDEX IF NOT EXISTS mirror.messages_cards ON messages(thread_id) WHERE kind = 'options';
    CREATE INDEX IF NOT EXISTS mirror.messages_waiting_ask ON messages(thread_id) WHERE json_extract(json, '$.needsYou.status') = 'waiting';
    CREATE TABLE IF NOT EXISTS mirror.thread_state (
      thread_id TEXT PRIMARY KEY,
      active_leaf_id TEXT
    );
  `);
  ensureRecallIndex(database);
  ensureMemoryIndex(database);
}

function open(): DatabaseSync {
  mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  const file = STATE_FILE();
  closeSync(openSync(file, "a", 0o600));
  try {
    chmodSync(file, 0o600);
  } catch {}
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA synchronous = NORMAL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS main.chat_followups (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      send_id TEXT,
      status TEXT NOT NULL,
      payload TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS main.chat_followups_receipt ON chat_followups(kind, owner_id, thread_id, send_id);
    CREATE TABLE IF NOT EXISTS main.search_index_outbox (
      kind TEXT NOT NULL,
      a TEXT NOT NULL,
      b TEXT NOT NULL,
      PRIMARY KEY (kind, a, b)
    );
    CREATE TABLE IF NOT EXISTS main.search_index_coverage (
      home TEXT NOT NULL,
      chat TEXT NOT NULL,
      target TEXT NOT NULL,
      PRIMARY KEY (home, chat, target)
    );
    CREATE TABLE IF NOT EXISTS main.command_receipts (
      kind TEXT NOT NULL,
      key TEXT NOT NULL,
      at INTEGER NOT NULL,
      result TEXT NOT NULL,
      PRIMARY KEY (kind, key)
    );
  `);
  ensureNativeRuns(db);
  ensureHistoryOutbox(db);
  ensureStateMeta(db);
  const later = messagesComeLater(process.env, DB_FILE());
  if (later) {
    mirrorPlace = "window";
    windowOpenedAt ??= Date.now();
    db.prepare("ATTACH DATABASE ? AS mirror").run(WINDOW_FILE());
    ensureMirrorTables(db);
    watchForMessages();
    return db;
  }
  closeSync(openSync(DB_FILE(), "a", 0o600));
  try {
    chmodSync(DB_FILE(), 0o600);
  } catch {}
  db.prepare("ATTACH DATABASE ? AS mirror").run(DB_FILE());
  ensureMirrorTables(db);
  if (existsSync(WINDOW_FILE())) {
    const merge = mergeWindow(DB_FILE(), WINDOW_FILE(), file);
    homeState.merged = { ...merge, at: Date.now(), windowMs: homeState.merged?.windowMs ?? 0 };
    console.log(`[home-state] the chats written while messages.db came back are in it now: ${merge.messages} message(s), ${merge.chats} chat(s), ${merge.memoryFiles} memory file(s), ${merge.drops} removal(s)`);
  }
  const moved = moveStateIn(db, "mirror");
  if (moved.rows) {
    homeState.moved = moved;
    console.log(`[home-state] moved ${moved.rows} row(s) of ${moved.tables} queue, receipt and run table(s) out of messages.db into ${HOME_STATE_FILE}`);
  }
  mirrorPlace = "messages";
  return db;
}

export function openMessagesFile(file: string): DatabaseSync {
  const database = new DatabaseSync(":memory:");
  database.prepare("ATTACH DATABASE ? AS mirror").run(file);
  ensureMirrorTables(database);
  return database;
}

export function moveHomeStateBack(): MovedRows {
  const database = db();
  if (mirrorPlace !== "messages") throw new HistoryMirrorRestoring("messages.db is still coming back");
  const moved = moveStateBack(database, "mirror");
  database.prepare("DELETE FROM main.state_meta WHERE key = 'moved'").run();
  for (const suffix of ["", "-wal", "-shm"]) rmSync(`${STATE_FILE()}${suffix}`, { force: true });
  return moved;
}

function ensureMemoryIndex(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS mirror.memory_files (
      bot_id TEXT NOT NULL,
      path TEXT NOT NULL,
      text TEXT NOT NULL,
      mtime_ms INTEGER NOT NULL,
      bytes INTEGER NOT NULL,
      PRIMARY KEY (bot_id, path)
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS mirror.memory_fts USING fts5(
      text, content='memory_files', content_rowid='rowid', tokenize='unicode61'
    );
    CREATE TRIGGER IF NOT EXISTS mirror.memory_fts_ai AFTER INSERT ON memory_files BEGIN
      INSERT INTO memory_fts(rowid, text) VALUES (new.rowid, new.text);
    END;
    CREATE TRIGGER IF NOT EXISTS mirror.memory_fts_ad AFTER DELETE ON memory_files BEGIN
      INSERT INTO memory_fts(memory_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
    END;
    CREATE TRIGGER IF NOT EXISTS mirror.memory_fts_au AFTER UPDATE ON memory_files BEGIN
      INSERT INTO memory_fts(memory_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
      INSERT INTO memory_fts(rowid, text) VALUES (new.rowid, new.text);
    END;
  `);
}

export function describeMissingFts5(error: unknown): Error | null {
  const message = error instanceof Error ? error.message : String(error);
  if (!/no such module:\s*fts5/i.test(message)) return null;
  return new Error(
    `later.dog needs SQLite with FTS5, which is built into Node 24 and newer (and into the app). ` +
    `This Node (${process.version}) has none: install Node 24 or newer. (${message})`,
  );
}

function ensureRecallIndex(db: DatabaseSync): void {
  const existed = db
    .prepare("SELECT 1 FROM mirror.sqlite_master WHERE type = 'table' AND name = 'messages_fts'")
    .get();
  try {
    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS mirror.messages_fts USING fts5(
        text, content='messages', content_rowid='rowid', tokenize='unicode61'
      );
    `);
  } catch (error) {
    throw describeMissingFts5(error) ?? error;
  }
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS mirror.messages_fts_ai AFTER INSERT ON messages BEGIN
      INSERT INTO messages_fts(rowid, text) VALUES (new.rowid, new.text);
    END;
    CREATE TRIGGER IF NOT EXISTS mirror.messages_fts_ad AFTER DELETE ON messages BEGIN
      INSERT INTO messages_fts(messages_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
    END;
    CREATE TRIGGER IF NOT EXISTS mirror.messages_fts_au AFTER UPDATE ON messages BEGIN
      INSERT INTO messages_fts(messages_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
      INSERT INTO messages_fts(rowid, text) VALUES (new.rowid, new.text);
    END;
  `);
  if (!existed) db.exec("INSERT INTO mirror.messages_fts(messages_fts) VALUES ('rebuild')");
}

const UPSERT_MESSAGE =
  "INSERT INTO messages (thread_id, id, at, role, kind, text, json) VALUES (?, ?, ?, ?, ?, ?, ?) " +
  "ON CONFLICT(thread_id, id) DO UPDATE SET at = excluded.at, role = excluded.role, kind = excluded.kind, " +
  "text = excluded.text, json = excluded.json";

const statements = new WeakMap<DatabaseSync, Map<string, StatementSync>>();
function statement(database: DatabaseSync, sql: string): StatementSync {
  let known = statements.get(database);
  if (!known) statements.set(database, known = new Map());
  let prepared = known.get(sql);
  if (!prepared) known.set(sql, prepared = database.prepare(sql));
  return prepared;
}

function db(): DatabaseSync {
  if (handle && handlePath === STATE_FILE() && existsSync(STATE_FILE()) && (mirrorPlace === "window" || existsSync(DB_FILE()))) return handle;
  try {
    handle?.close();
  } catch {}
  replyReserve.close();
  handle = open();
  replyReserve.prepare(DATA_DIR);
  handlePath = STATE_FILE();
  return handle;
}

let transactionDepth = 0;
function transaction<T>(fn: (database: DatabaseSync) => T): T {
  const database = db();
  if (transactionDepth > 0) {
    const savepoint = `command_${transactionDepth}`;
    database.exec(`SAVEPOINT ${savepoint}`);
    transactionDepth += 1;
    try {
      const result = fn(database);
      database.exec(`RELEASE ${savepoint}`);
      return result;
    } catch (error) {
      rollbackQuietly(database, `ROLLBACK TO ${savepoint}`);
      rollbackQuietly(database, `RELEASE ${savepoint}`);
      throw error;
    } finally { transactionDepth -= 1; }
  }
  database.exec("BEGIN IMMEDIATE");
  transactionDepth = 1;
  try {
    const result = fn(database);
    database.exec("COMMIT");
    return result;
  } catch (error) {
    rollbackQuietly(database);
    throw error;
  } finally {
    transactionDepth = 0;
  }
}

export interface FollowupPayload {
  text: string;
  prompt?: string;
  replyToId?: string;
  sendId?: string;
  reason?: SteerQueueReason;
  unattended?: boolean;
  peerAsk?: Message["peerAsk"];
  via?: "api" | "call";
  sender?: ResolvedSender;
  trigger?: UsageTrigger;
  queuedAt?: number;
  aside?: {
    fromBotId: string;
    fromBotName: string;
    unattended?: boolean;
    commsDepth: number;
  };
}
export type FollowupStatus = "pending" | "dispatching" | "interrupted" | "cancelled";
export interface ChatFollowup {
  id: string;
  kind: "bot" | "channel" | "aside";
  ownerId: string;
  threadId: string;
  status: FollowupStatus;
  payload: FollowupPayload;
}

function writeFollowups(write: (connection: DatabaseSync) => void): void {
  const connection = db();
  connection.exec("PRAGMA synchronous = FULL");
  try {
    connection.exec("BEGIN IMMEDIATE");
    try { write(connection); connection.exec("COMMIT"); }
    catch (error) { rollbackQuietly(connection); throw error; }
  } finally { connection.exec("PRAGMA synchronous = NORMAL"); }
}

export interface StoredCommandReceipt {
  kind: string;
  key: string;
  at: number;
  result: string;
}

export function readCommandReceipt(kind: string, key: string): StoredCommandReceipt | null {
  const row = statement(db(), "SELECT kind, key, at, result FROM command_receipts WHERE kind = ? AND key = ?")
    .get(kind, key) as StoredCommandReceipt | undefined;
  return row ?? null;
}

export function withCommandReceipt(
  kind: string,
  key: string,
  apply: () => string,
  at: number,
): { result: string; replayed: boolean } {
  return transaction((database) => {
    const existing = statement(database, "SELECT result FROM command_receipts WHERE kind = ? AND key = ?")
      .get(kind, key) as { result: string } | undefined;
    if (existing) return { result: existing.result, replayed: true };
    const result = apply();
    statement(database, "INSERT INTO command_receipts(kind, key, at, result) VALUES (?, ?, ?, ?)")
      .run(kind, key, at, result);
    return { result, replayed: false };
  });
}

export function saveChatFollowup(followup: Omit<ChatFollowup, "status">): void {
  writeFollowups((connection) => connection.prepare(
    "INSERT INTO chat_followups(id, kind, owner_id, thread_id, send_id, status, payload) VALUES (?, ?, ?, ?, ?, 'pending', ?)",
  ).run(followup.id, followup.kind, followup.ownerId, followup.threadId, followup.payload.sendId ?? null, JSON.stringify(followup.payload)));
}

export function settleChatFollowups(ids: string[], status: FollowupStatus | null): void {
  if (!ids.length) return;
  writeFollowups((connection) => {
    const statement = connection.prepare(status === null
      ? "DELETE FROM chat_followups WHERE id = ?"
      : status === "cancelled"
        ? "UPDATE chat_followups SET status = ?, payload = '{\"text\":\"\"}' WHERE id = ?"
        : "UPDATE chat_followups SET status = ? WHERE id = ?");
    for (const id of ids) {
      if (status === null) statement.run(id);
      else statement.run(status, id);
    }
  });
}

export function chatFollowups(kind?: ChatFollowup["kind"]): ChatFollowup[] {
  const rows = (kind
    ? statement(db(), "SELECT * FROM chat_followups WHERE kind = ? ORDER BY rowid").all(kind)
    : statement(db(), "SELECT * FROM chat_followups ORDER BY rowid").all()) as Array<{
      id: string; kind: ChatFollowup["kind"]; owner_id: string; thread_id: string; status: FollowupStatus; payload: string;
    }>;
  return rows.map((row) => ({ id: row.id, kind: row.kind, ownerId: row.owner_id, threadId: row.thread_id,
    status: row.status, payload: JSON.parse(row.payload) as FollowupPayload }));
}

export function cancelledChatFollowup(kind: ChatFollowup["kind"], ownerId: string, threadId: string, sendId: string): boolean {
  return Boolean(db().prepare(
    "SELECT 1 FROM chat_followups WHERE kind = ? AND owner_id = ? AND thread_id = ? AND send_id = ? AND status = 'cancelled'",
  ).get(kind, ownerId, threadId, sendId));
}

const rowToMessage = (row: { json: string }): Message => JSON.parse(row.json) as Message;

export interface ThreadRows {
  messages: Message[];
  activeLeafId: string | null;
}

let mirrorThreadReads = 0;
const mirrorReadCallers = new Map<string, number>();

export function historyMirrorReads(): { count: number; from: Array<[string, number]> } {
  return { count: mirrorThreadReads, from: [...mirrorReadCallers].sort((a, b) => b[1] - a[1]).slice(0, 8) };
}

function noteMirrorRead(): void {
  mirrorThreadReads += 1;
  const names = (new Error().stack ?? "").split("\n").slice(3, 9)
    .map((line) => /^\s*at (?:async )?([^\s(]+)/.exec(line)?.[1] ?? "?")
    .filter((name) => !/^(?:Store\.)?(?:thread|cacheThread|messagesTail|messagesFor|messagesWithoutCaching|activePath|activeLeaf|readThread|readThreadTail|Object\.<anonymous>)$/.test(name));
  const key = names.slice(0, 3).join(" < ").slice(0, 160) || "unknown";
  if (mirrorReadCallers.size < 200 || mirrorReadCallers.has(key)) mirrorReadCallers.set(key, (mirrorReadCallers.get(key) ?? 0) + 1);
}

function wholeChatWhileRestoring(threadId: string, limit: number): ThreadTailRows {
  if (limit === 0) {
    noteWindowRead(false);
    return { messages: [], activeLeafId: indexReads?.index.tailWithoutLeaf(threadId, 0)?.leaf ?? null, hasMore: true };
  }
  const whole = limit === WHOLE_CHAT;
  const tail = indexReads ? indexReads.index.tailWithoutLeaf(threadId, limit, !whole) : null;
  if (tail && (!whole || !tail.hasMore)) {
    noteWindowRead(false);
    return { messages: tail.rows.map((json) => rowToMessage({ json })), activeLeafId: tail.leaf, hasMore: tail.hasMore };
  }
  if (!whole) {
    noteWindowRead(false);
    return { messages: [], activeLeafId: null, hasMore: true };
  }
  const fetched = wholeFromObject?.(threadId) ?? null;
  if (fetched) {
    noteWindowRead(false);
    homeState.windowFetched += 1;
    return withWindowWrites(threadId, fetched);
  }
  noteWindowRead(true);
  throw new HistoryMirrorRestoring(`this chat is not readable yet: the home is still bringing back its chat history`);
}

export type WholeChatFromObject = (threadId: string) => { rows: ReadonlyArray<{ id: string; json: string }>; leaf: string | null } | null;
let wholeFromObject: WholeChatFromObject | null = null;

export function readWholeChatsFromObjects(next: WholeChatFromObject | null): void {
  wholeFromObject = next;
}

export function withWindowWrites(threadId: string, object: { rows: ReadonlyArray<{ id: string; json: string }>; leaf: string | null }): ThreadRows {
  const database = db();
  if (mirrorPlace !== "window") return { messages: object.rows.map(rowToMessage), activeLeafId: object.leaf };
  const dropped = tableHere(database, "main", "mirror_window_drops") && Boolean(database.prepare("SELECT 1 FROM main.mirror_window_drops WHERE kind = 'c' AND a = ? LIMIT 1").get(threadId));
  const written = statement(database, "SELECT id, json FROM mirror.messages WHERE thread_id = ? ORDER BY rowid").all(threadId) as Array<{ id: string; json: string }>;
  const leaf = (statement(database, "SELECT active_leaf_id FROM mirror.thread_state WHERE thread_id = ?").get(threadId) as { active_leaf_id: string | null } | undefined)?.active_leaf_id;
  const rows = dropped ? [] : object.rows.map((row) => ({ id: row.id, json: row.json }));
  const at = new Map(rows.map((row, index) => [row.id, index]));
  for (const row of written) {
    const index = at.get(row.id);
    if (index === undefined) {
      at.set(row.id, rows.length);
      rows.push(row);
    } else rows[index] = row;
  }
  return { messages: rows.map(rowToMessage), activeLeafId: leaf !== undefined ? leaf : dropped ? null : object.leaf };
}

function tableHere(database: DatabaseSync, schema: string, name: string): boolean {
  return Boolean(database.prepare(`SELECT 1 FROM ${schema}.sqlite_master WHERE type = 'table' AND name = ?`).get(name));
}

const WHOLE_CHAT = Number.MAX_SAFE_INTEGER;

function wholeChatFromIndex(index: ChatIndex, threadId: string): ThreadRows | undefined {
  const tail = index.tailWithoutLeaf(threadId, WHOLE_CHAT);
  return tail && !tail.hasMore ? { messages: tail.rows.map((json) => rowToMessage({ json })), activeLeafId: tail.leaf } : undefined;
}

export function readThread(threadId: string, legacyFile: string): ThreadRows {
  if (db() && mirrorPlace === "window") return wholeChatWhileRestoring(threadId, WHOLE_CHAT);
  if (indexReads && indexReads.mode !== "off") return indexReads.answer("whole", [threadId], () => readThreadHere(threadId, legacyFile), (index) => wholeChatFromIndex(index, threadId));
  return readThreadHere(threadId, legacyFile);
}

function readThreadHere(threadId: string, legacyFile: string): ThreadRows {
  noteMirrorRead();
  const rows = statement(db(), "SELECT json FROM messages WHERE thread_id = ? ORDER BY rowid")
    .all(threadId) as Array<{ json: string }>;
  if (rows.length) {
    const state = statement(db(), "SELECT active_leaf_id FROM thread_state WHERE thread_id = ?")
      .get(threadId) as { active_leaf_id: string | null } | undefined;
    return { messages: rows.map(rowToMessage), activeLeafId: state?.active_leaf_id ?? null };
  }
  return importLegacy(threadId, legacyFile);
}

export interface ThreadTailRows extends ThreadRows {
  hasMore?: boolean;
}

export function hasPendingRequest(threadId: string, legacyFile: string): boolean {
  return indexReads ? indexReads.answer("request", [threadId], () => hasPendingRequestHere(threadId, legacyFile), (index) => index.has(threadId, "request")) : hasPendingRequestHere(threadId, legacyFile);
}

function hasPendingRequestHere(threadId: string, legacyFile: string): boolean {
  const database = mirrorForRead();
  const pending = database.prepare(
    "SELECT 1 FROM messages WHERE thread_id = ? AND role = 'user' " +
    "AND json_extract(json, '$.requestPending') = 1 AND json_extract(json, '$.requestCancelled') IS NOT 1 LIMIT 1",
  ).get(threadId);
  if (pending) return true;
  const known = statement(database, "SELECT 1 FROM thread_state WHERE thread_id = ?").get(threadId)
    || statement(database, "SELECT 1 FROM messages WHERE thread_id = ? LIMIT 1").get(threadId);
  return !known && existsSync(legacyFile);
}

export function threadHasWaitingAsk(threadId: string): boolean | null {
  const answer = threadHasWaitingAskAnswer(threadId);
  return answer === null && db() && mirrorPlace === "window" ? false : answer;
}

function threadHasWaitingAskAnswer(threadId: string): boolean | null {
  return indexReads ? indexReads.answer("waiting", [threadId], () => threadHasWaitingAskHere(threadId), (index) => index.has(threadId, "waiting") ? true : index.latestAts([threadId]).size ? false : null) : threadHasWaitingAskHere(threadId);
}

function threadHasWaitingAskHere(threadId: string): boolean | null {
  const database = mirrorForRead();
  if (statement(database, "SELECT 1 FROM messages WHERE thread_id = ? AND json_extract(json, '$.needsYou.status') = 'waiting' LIMIT 1").get(threadId)) return true;
  return statement(database, "SELECT 1 FROM messages WHERE thread_id = ? LIMIT 1").get(threadId) ? false : null;
}

export function openInTail(threadId: string, limit: number, local: () => boolean): boolean {
  return indexReads && indexReads.mode !== "off" ? indexReads.answer("open", [threadId], local, (index) => index.openInLast(threadId, limit)) : local();
}

export function readKeptTail(threadId: string, limit: number): { messages: Message[]; complete: boolean } | null {
  if (!indexReads || indexReads.mode !== "on") return null;
  const index = indexReads.index;
  const kept = index.tailWithoutLeaf(threadId, limit, true);
  if (!kept) return null;
  return { messages: kept.rows.map((json) => rowToMessage({ json })), complete: kept.rows.length >= Math.min(limit, index.stats(threadId).count) };
}

export function readShownTail(threadId: string, legacyFile: string, cap: number, enough: (messages: readonly Message[], complete: boolean) => boolean, firstRows = cap): ThreadTailRows {
  if (!indexReads || indexReads.mode === "off") return readThreadTailHere(threadId, legacyFile, cap);
  return indexReads.answer("shown", [threadId], () => readThreadTailHere(threadId, legacyFile, cap), (index) => shownFromIndex(index, threadId, cap, enough, firstRows));
}

function shownFromIndex(index: ChatIndex, threadId: string, cap: number, enough: (messages: readonly Message[], complete: boolean) => boolean, firstRows: number): ThreadTailRows | undefined {
  for (const rows of shownSlices(cap, firstRows)) {
    const tail = index.tail(threadId, rows, true);
    if (!tail) return undefined;
    const messages = tail.rows.map((json) => rowToMessage({ json }));
    if (enough(messages, !tail.hasMore || messages.length >= cap)) return { messages, activeLeafId: tail.leaf, hasMore: tail.hasMore };
    if (tail.rows.length < rows) return undefined;
  }
  return undefined;
}

export function readThreadTail(threadId: string, legacyFile: string, limit: number): ThreadTailRows {
  if (!indexReads || indexReads.mode === "off") return readThreadTailHere(threadId, legacyFile, limit);
  return indexReads.answer("tail", [threadId], () => readThreadTailHere(threadId, legacyFile, limit), (index) => {
    const tail = index.tail(threadId, limit);
    return tail ? { messages: tail.rows.map((json) => rowToMessage({ json })), activeLeafId: tail.leaf, hasMore: tail.hasMore } : undefined;
  });
}

function readThreadTailHere(threadId: string, legacyFile: string, limit: number): ThreadTailRows {
  if (db() && mirrorPlace === "window") return wholeChatWhileRestoring(threadId, limit);
  noteMirrorRead();
  const rows = statement(db(), "SELECT json FROM messages WHERE thread_id = ? ORDER BY rowid DESC LIMIT ?")
    .all(threadId, limit + 1) as Array<{ json: string }>;
  if (rows.length) {
    const hasMore = rows.length > limit;
    if (hasMore) rows.length = limit;
    rows.reverse();
    const state = statement(db(), "SELECT active_leaf_id FROM thread_state WHERE thread_id = ?")
      .get(threadId) as { active_leaf_id: string | null } | undefined;
    return { messages: rows.map(rowToMessage), activeLeafId: state?.active_leaf_id ?? null, hasMore };
  }
  return importLegacy(threadId, legacyFile);
}

function importLegacy(threadId: string, legacyFile: string): ThreadRows {
  let messages: Message[] = [];
  let activeLeafId: string | null = null;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(legacyFile, "utf8"));
  } catch {
    return { messages, activeLeafId };
  }
  if (Array.isArray(raw)) messages = raw as Message[];
  else if (raw && typeof raw === "object") {
    messages = ((raw as { messages?: Message[] }).messages ?? []) as Message[];
    activeLeafId = (raw as { activeLeafId?: string | null }).activeLeafId ?? null;
  }
  const insert = statement(db(), UPSERT_MESSAGE);
  db().exec("BEGIN");
  try {
    for (const message of messages) {
      insert.run(threadId, message.id, message.at, message.role, message.kind, message.text ?? null, JSON.stringify(message));
    }
    setActiveLeaf(threadId, activeLeafId);
    db().exec("COMMIT");
  } catch (error) {
    rollbackQuietly(db());
    throw error;
  }
  try {
    renameSync(legacyFile, `${legacyFile}.imported`);
    try {
      chmodSync(`${legacyFile}.imported`, 0o600);
    } catch {}
  } catch {}
  return { messages, activeLeafId };
}

export function insertMessage(threadId: string, message: Message): void {
  const database = db();
  const json = JSON.stringify(message);
  statement(database, UPSERT_MESSAGE)
    .run(threadId, message.id, message.at, message.role, message.kind, message.text ?? null, json);
  if (historyOutbox) noteHistoryMessage(database, threadId, message.id, json, message.at);
  noteSendable(message.id, json);
  rowWatch?.put(threadId, message, json);
  writes?.message(threadId, message.id);
}

export function importThread(threadId: string, messages: Message[], activeLeafId: string | null): void {
  if (db() && mirrorPlace === "window") throw new HistoryMirrorRestoring("chats can be imported once the home has brought back its chat history");
  transaction((database) => {
    if (statement(database, "SELECT 1 FROM messages WHERE thread_id = ? LIMIT 1").get(threadId) ||
        statement(database, "SELECT 1 FROM thread_state WHERE thread_id = ?").get(threadId)) {
      throw new Error("Cannot import over an existing conversation");
    }
    for (const message of messages) insertMessage(threadId, message);
    setActiveLeaf(threadId, activeLeafId);
  });
}

function writeMessage(message: Message, write: () => void): void {
  if (message.role === "bot" && message.kind === "text") replyReserve.save(write);
  else write();
}

export function appendMessage(threadId: string, message: Message): void {
  writeMessage(message, () => transaction(() => {
    insertMessage(threadId, message);
    setActiveLeaf(threadId, message.id);
  }));
  if (message.role === "user") replyReserve.prepare(DATA_DIR);
}

export function updateMessage(threadId: string, message: Message): void {
  const json = JSON.stringify(message);
  let changed = false;
  writeMessage(message, () => {
    const database = db();
    changed = mirrorPlace === "window"
      ? Number(statement(database, UPSERT_MESSAGE).run(threadId, message.id, message.at, message.role, message.kind, message.text ?? null, json).changes) > 0
      : Number(statement(database, "UPDATE messages SET at = ?, role = ?, kind = ?, text = ?, json = ? WHERE thread_id = ? AND id = ?")
        .run(message.at, message.role, message.kind, message.text ?? null, json, threadId, message.id).changes) > 0;
    if (historyOutbox && changed) noteHistoryMessage(database, threadId, message.id, json, message.at);
    if (changed) noteSendable(message.id, json);
  });
  if (changed) rowWatch?.put(threadId, message, json);
  writes?.message(threadId, message.id);
}

function cardsFromIndex(keep: (card: Record<string, unknown>) => boolean) {
  return (index: ChatIndex) => index.openCards()
    .map((row) => ({ threadId: row.threadId, message: cardOf(row.json) }))
    .filter((row) => row.message.kind === "options" && row.message.card && keep(row.message.card as unknown as Record<string, unknown>));
}

export function openPermissionCards(): Array<{ threadId: string; message: Message }> {
  const keep = (card: Record<string, unknown>) => card.requestType === "permission" && unanswered(card as never) && !flagged(card.dismissed) && !flagged(card.expired);
  return indexReads ? indexReads.answer("cards", "all", openPermissionCardsHere, cardsFromIndex(keep)) : openPermissionCardsHere();
}

function openPermissionCardsHere(): Array<{ threadId: string; message: Message }> {
  const rows = mirrorForRead()
    .prepare(
      "SELECT thread_id, json FROM messages " +
      "WHERE kind = 'options' AND json_extract(json, '$.card.requestType') = 'permission' " +
      "AND json_extract(json, '$.card.answered') IS NULL " +
      "AND COALESCE(json_extract(json, '$.card.dismissed'), 0) = 0 " +
      "AND COALESCE(json_extract(json, '$.card.expired'), 0) = 0",
    )
    .all() as Array<{ thread_id: string; json: string }>;
  return rows.map((row) => ({ threadId: row.thread_id, message: JSON.parse(row.json) as Message }));
}

export function openRequestCards(tools: readonly string[]): Array<{ threadId: string; message: Message }> {
  if (!tools.length) return [];
  const keep = (card: Record<string, unknown>) => tools.includes(card.tool as string) && typeof card.requestId === "string" && card.requestId !== "" && unanswered(card as never) && !flagged(card.dismissed);
  return indexReads ? indexReads.answer("cards", "all", () => openRequestCardsHere(tools), cardsFromIndex(keep)) : openRequestCardsHere(tools);
}

function openRequestCardsHere(tools: readonly string[]): Array<{ threadId: string; message: Message }> {
  const rows = mirrorForRead()
    .prepare(
      "SELECT thread_id, json FROM messages " +
      `WHERE kind = 'options' AND json_extract(json, '$.card.tool') IN (${tools.map(() => "?").join(", ")}) ` +
      "AND COALESCE(json_extract(json, '$.card.requestId'), '') <> '' " +
      "AND json_extract(json, '$.card.answered') IS NULL " +
      "AND COALESCE(json_extract(json, '$.card.dismissed'), 0) = 0",
    )
    .all(...tools) as Array<{ thread_id: string; json: string }>;
  return rows.map((row) => ({ threadId: row.thread_id, message: JSON.parse(row.json) as Message }));
}

export function questionCardsCountingDown(): Array<{ threadId: string; message: Message }> {
  const keep = (card: Record<string, unknown>) => card.autoAnswerAt !== undefined && card.autoAnswerAt !== null;
  return indexReads ? indexReads.answer("cards", "all", questionCardsCountingDownHere, cardsFromIndex(keep)) : questionCardsCountingDownHere();
}

function questionCardsCountingDownHere(): Array<{ threadId: string; message: Message }> {
  const rows = mirrorForRead()
    .prepare(
      "SELECT thread_id, json FROM messages " +
      "WHERE kind = 'options' AND json_extract(json, '$.card.autoAnswerAt') IS NOT NULL",
    )
    .all() as Array<{ thread_id: string; json: string }>;
  return rows.map((row) => ({ threadId: row.thread_id, message: JSON.parse(row.json) as Message }));
}

export function setActiveLeaf(threadId: string, leafId: string | null): void {
  const database = db();
  if (historyOutbox) noteHistoryChat(database, threadId, false);
  database
    .prepare(
      "INSERT INTO thread_state (thread_id, active_leaf_id) VALUES (?, ?) " +
        "ON CONFLICT(thread_id) DO UPDATE SET active_leaf_id = excluded.active_leaf_id",
    )
    .run(threadId, leafId);
  rowWatch?.leaf(threadId, leafId);
}

export function latestMessageAts(threadIds: readonly string[]): Map<string, number> {
  const local = () => latestAtsWhere(threadIds, "");
  return indexReads ? indexReads.answer("latest", threadIds, local, (index) => index.latestAts(threadIds)) : local();
}

export function latestPersonMessageAts(threadIds: readonly string[]): Map<string, number> {
  const local = () => latestAtsWhere(threadIds, "AND role = 'user' AND kind = 'text' AND json_extract(json, '$.peerAsk') IS NULL");
  return indexReads ? indexReads.answer("person", threadIds, local, (index) => index.latestAts(threadIds, true)) : local();
}

function latestAtsWhere(threadIds: readonly string[], condition: string): Map<string, number> {
  const ids = [...new Set(threadIds.filter((id) => id.length > 0))];
  const out = new Map<string, number>();
  const chunk = 400;
  const database = mirrorForRead();
  for (let i = 0; i < ids.length; i += chunk) {
    const slice = ids.slice(i, i + chunk);
    const placeholders = slice.map(() => "?").join(", ");
    const rows = database
      .prepare(`SELECT thread_id, MAX(at) AS at FROM messages WHERE thread_id IN (${placeholders}) ${condition} GROUP BY thread_id`)
      .all(...slice) as Array<{ thread_id: string; at: number }>;
    for (const row of rows) {
      if (typeof row.at === "number" && Number.isFinite(row.at)) out.set(row.thread_id, row.at);
    }
  }
  return out;
}

export function deleteThread(threadId: string): void {
  writeFollowups((connection) => {
    deleteNativeRuns(connection, threadId);
    statement(connection, "DELETE FROM chat_followups WHERE thread_id = ?").run(threadId);
    statement(connection, "DELETE FROM messages WHERE thread_id = ?").run(threadId);
    statement(connection, "DELETE FROM thread_state WHERE thread_id = ?").run(threadId);
    if (mirrorPlace === "window") noteWindowDrop(connection, "chat", threadId);
    if (historyOutbox) noteHistoryChat(connection, threadId, true);
  });
  rowWatch?.drop(threadId);
  writes?.chat(threadId);
}

export const historyDatabase = {
  read: <T>(read: (database: DatabaseSync) => T): T => read(db()),
  write: <T>(write: (database: DatabaseSync) => T): T => transaction(write),
};

export const nativeRunDatabase = {
  read: <T>(read: (database: DatabaseSync) => T): T => read(db()),
  write: <T>(write: (database: DatabaseSync) => T): T => transaction(write),
};

export function threadsReferencing(fragment: string): string[] {
  if (!fragment) return [];
  return indexReads ? indexReads.answer("refs", "all", () => threadsReferencingHere(fragment), (index) => index.referencing(fragment)) : threadsReferencingHere(fragment);
}

function threadsReferencingHere(fragment: string): string[] {
  const rows = statement(mirrorForRead(), "SELECT DISTINCT thread_id FROM messages WHERE instr(json, ?) > 0").all(fragment) as Array<{ thread_id: string }>;
  return rows.map((row) => row.thread_id);
}

export function searchMessages(query: string, limit = 40, threadId?: string): SearchHit[] {
  return searchMessagesInDatabase(mirrorForRead(), query, limit, threadId);
}

export async function searchMessagesAsync(query: string, limit = 40, threadId?: string, chats?: readonly string[]): Promise<SearchHit[]> {
  if (!query.trim() || (chats && !chats.length)) return [];
  if (!messagesMirrorReady()) await whenMessagesMirrorReady();
  searchWorker ??= new MessageSearchWorker(DB_FILE());
  return searchWorker.search(query, limit, threadId, chats);
}

export interface RecallHit {
  threadId: string;
  messageId: string;
  at: number;
  role: string;
  kind?: "digest";
  snippet: string;
  from?: string;
  peer?: string;
}

function peerAuthor(peerName: string | null, text: string): string | null {
  return peerName ?? peerProvenanceAuthor(text);
}

const PEER_NOTE_HEAD_CHARS = 160;

const SNIPPET_TOKENS = 48;

export function readMessageText(
  threadId: string,
  messageId: string,
): { threadId: string; messageId: string; at: number; role: string; text: string; from?: string; peer?: string } | null {
  const row = mirrorForRead()
    .prepare(
      "SELECT at, role, text, json_extract(json, '$.from.name') AS from_name, " +
        "json_extract(json, '$.peerAsk.name') AS peer_name FROM messages " +
        "WHERE thread_id = ? AND id = ? AND kind = 'text' AND text IS NOT NULL",
    )
    .get(threadId, messageId) as
    | { at: number; role: string; text: string; from_name: string | null; peer_name: string | null }
    | undefined;
  if (!row) return null;
  const peer = peerAuthor(row.peer_name, row.text);
  return {
    threadId,
    messageId,
    at: row.at,
    role: row.role,
    text: row.text,
    ...(row.from_name ? { from: row.from_name } : {}),
    ...(peer ? { peer } : {}),
  };
}

export function messageTextOf(
  threadId: string,
  message: Message,
): { threadId: string; messageId: string; at: number; role: string; text: string; from?: string; peer?: string } | null {
  if (message.kind !== "text" || typeof message.text !== "string") return null;
  const peer = peerAuthor(message.peerAsk?.name ?? null, message.text);
  return {
    threadId,
    messageId: message.id,
    at: message.at,
    role: message.role,
    text: message.text,
    ...(message.from?.name ? { from: message.from.name } : {}),
    ...(peer ? { peer } : {}),
  };
}

type RecallRow = {
  thread_id: string;
  id: string;
  at: number;
  role: string;
  kind: string;
  from_name: string | null;
  peer_name: string | null;
  head: string;
  snippet: string;
};

function recallRead(query: string, threadIds: readonly string[], limit: number, range: RecallRange | undefined, mode: SearchMode, guard = ""): ReadQuery | null {
  const match = ftsQuery(query, mode);
  if (!match || !threadIds.length) return null;
  const placeholders = threadIds.map(() => "?").join(", ");
  const window = rangeClause(range, "m.at");
  return {
    sql:
      "SELECT m.thread_id, m.id, m.at, m.role, m.kind, json_extract(m.json, '$.from.name') AS from_name, " +
      `json_extract(m.json, '$.peerAsk.name') AS peer_name, substr(m.text, 1, ${PEER_NOTE_HEAD_CHARS}) AS head, ` +
      `snippet(messages_fts, 0, '[', ']', '…', ${SNIPPET_TOKENS}) AS snippet ` +
      "FROM messages_fts JOIN messages m ON m.rowid = messages_fts.rowid " +
      `WHERE messages_fts MATCH ? AND m.kind IN ('text', 'digest') AND m.thread_id IN (${placeholders})${window.sql}${guard} ` +
      "ORDER BY (m.kind = 'digest'), bm25(messages_fts), m.at DESC LIMIT ?",
    params: [match, ...threadIds, ...window.params, limit],
  };
}

function recallHits(rows: RecallRow[]): RecallHit[] {
  return rows.map((row) => {
    const peer = peerAuthor(row.peer_name, row.head);
    return {
      threadId: row.thread_id,
      messageId: row.id,
      at: row.at,
      role: row.role,
      ...(row.kind === "digest" ? { kind: "digest" as const } : {}),
      snippet: row.snippet.replace(/\s+/g, " ").trim(),
      ...(row.from_name ? { from: row.from_name } : {}),
      ...(peer ? { peer } : {}),
    };
  });
}

function readHere<T>(read: ReadQuery | null): T[] {
  return read ? mirrorForRead().prepare(read.sql).all(...read.params) as T[] : [];
}

export const RECALL_BUDGET_MS = 3_000;

async function readOffThread<T>(read: ReadQuery | null): Promise<T[]> {
  if (!read) return [];
  return (await readAllOffThread([read]))[0] as T[];
}

async function readAllOffThread(reads: ReadQuery[]): Promise<unknown[][]> {
  if (!reads.length) return [];
  if (!messagesMirrorReady()) await whenMessagesMirrorReady();
  recallWorker ??= new MessageSearchWorker(DB_FILE(), RECALL_BUDGET_MS);
  return recallWorker.read(reads);
}

export function recallMessages(query: string, threadIds: readonly string[], limit = 12, range?: RecallRange, mode: SearchMode = "all"): RecallHit[] {
  return recallHits(readHere<RecallRow>(recallRead(query, threadIds, limit, range, mode)));
}

export async function recallMessagesOffThread(query: string, threadIds: readonly string[], limit = 12, range?: RecallRange, mode: SearchMode = "all"): Promise<RecallHit[]> {
  return recallHits(await readOffThread<RecallRow>(recallRead(query, threadIds, limit, range, mode, WITHIN_BUDGET)));
}

const RECENT_HEAD_CHARS = 240;

type RecentRow = { thread_id: string; id: string; at: number; role: string; from_name: string | null; peer_name: string | null; head: string };

function recentRead(threadIds: readonly string[], range: RecallRange, limit: number, guard = ""): ReadQuery | null {
  if (!threadIds.length) return null;
  const placeholders = threadIds.map(() => "?").join(", ");
  const window = rangeClause(range, "m.at");
  return {
    sql:
      "SELECT m.thread_id, m.id, m.at, m.role, json_extract(m.json, '$.from.name') AS from_name, " +
      `json_extract(m.json, '$.peerAsk.name') AS peer_name, substr(m.text, 1, ${Math.max(PEER_NOTE_HEAD_CHARS, RECENT_HEAD_CHARS)}) AS head ` +
      `FROM messages m WHERE m.kind = 'text' AND m.text IS NOT NULL AND m.thread_id IN (${placeholders})${window.sql}${guard} ` +
      "ORDER BY m.at DESC LIMIT ?",
    params: [...threadIds, ...window.params, limit],
  };
}

function recentHits(rows: RecentRow[]): RecallHit[] {
  return rows.map((row) => {
    const peer = peerAuthor(row.peer_name, row.head);
    const folded = row.head.replace(/\s+/g, " ").trim();
    return {
      threadId: row.thread_id,
      messageId: row.id,
      at: row.at,
      role: row.role,
      snippet: folded.length > RECENT_HEAD_CHARS ? `${folded.slice(0, RECENT_HEAD_CHARS)}…` : folded,
      ...(row.from_name ? { from: row.from_name } : {}),
      ...(peer ? { peer } : {}),
    };
  });
}

export function recentMessages(threadIds: readonly string[], range: RecallRange, limit = 12): RecallHit[] {
  return recentHits(readHere<RecentRow>(recentRead(threadIds, range, limit)));
}

export async function recentMessagesOffThread(threadIds: readonly string[], range: RecallRange, limit = 12): Promise<RecallHit[]> {
  return recentHits(await readOffThread<RecentRow>(recentRead(threadIds, range, limit, WITHIN_BUDGET)));
}

export interface ThreadLatest {
  threadId: string;
  messageId: string;
  at: number;
  head: string;
}

export function latestSaidByBot(threadIds: readonly string[], botId: string, since: number, limit = 20): ThreadLatest[] {
  if (!threadIds.length) return [];
  const local = () => latestSaidByBotHere(threadIds, botId, since, limit);
  return indexReads ? indexReads.answer("said", threadIds, local, (index) => index.latestSaidByBot(threadIds, botId, since, limit)) : local();
}

function latestSaidByBotHere(threadIds: readonly string[], botId: string, since: number, limit: number): ThreadLatest[] {
  const placeholders = threadIds.map(() => "?").join(", ");
  const rows = statement(mirrorForRead(),
      "SELECT thread_id, id, at, head FROM (" +
        "SELECT m.thread_id, m.id, m.at, substr(m.text, 1, 400) AS head, " +
        "ROW_NUMBER() OVER (PARTITION BY m.thread_id ORDER BY m.at DESC) AS rn " +
        "FROM messages m " +
        `WHERE m.kind = 'text' AND m.role = 'bot' AND m.text IS NOT NULL AND m.at >= ? AND m.thread_id IN (${placeholders}) ` +
        "AND (json_extract(m.json, '$.from.botId') IS NULL OR json_extract(m.json, '$.from.botId') = ?)" +
        ") WHERE rn = 1 ORDER BY at DESC LIMIT ?",
  )
    .all(since, ...threadIds, botId, limit) as Array<{ thread_id: string; id: string; at: number; head: string }>;
  return rows.map((row) => ({
    threadId: row.thread_id,
    messageId: row.id,
    at: row.at,
    head: row.head.replace(/\s+/g, " ").trim(),
  }));
}

export interface MemoryFileStat {
  path: string;
  mtimeMs: number;
  bytes: number;
}

export function indexMemoryFile(botId: string, path: string, text: string, stat: { mtimeMs: number; bytes: number }): void {
  db()
    .prepare(
      "INSERT INTO memory_files (bot_id, path, text, mtime_ms, bytes) VALUES (?, ?, ?, ?, ?) " +
        "ON CONFLICT(bot_id, path) DO UPDATE SET text = excluded.text, mtime_ms = excluded.mtime_ms, bytes = excluded.bytes",
    )
    .run(botId, path, text, Math.trunc(stat.mtimeMs), stat.bytes);
  writes?.memory(botId, path);
}

export function removeMemoryFile(botId: string, path: string): void {
  const database = db();
  statement(database, "DELETE FROM memory_files WHERE bot_id = ? AND path = ?").run(botId, path);
  if (mirrorPlace === "window") noteWindowDrop(database, "memory", botId, path);
  writes?.memory(botId, path);
}

export async function readForIndex(reads: ReadQuery[]): Promise<unknown[][]> {
  if (!reads.length) return [];
  if (!messagesMirrorReady()) await whenMessagesMirrorReady();
  indexWorker ??= new MessageSearchWorker(DB_FILE(), 10_000);
  return indexWorker.read(reads);
}

export type IndexOutboxKey = { kind: "message"; chat: string; id: string } | { kind: "chat"; chat: string } | { kind: "memory"; dog: string; path: string };

function outboxRow(key: IndexOutboxKey): [string, string, string] {
  if (key.kind === "message") return ["m", key.chat, key.id];
  if (key.kind === "chat") return ["c", key.chat, ""];
  return ["f", key.dog, key.path];
}

export const indexOutbox = {
  put: (key: IndexOutboxKey): void => void statement(db(), "INSERT OR IGNORE INTO search_index_outbox (kind, a, b) VALUES (?, ?, ?)").run(...outboxRow(key)),
  all: (): IndexOutboxKey[] => (statement(db(), "SELECT kind, a, b FROM search_index_outbox").all() as Array<{ kind: string; a: string; b: string }>)
    .map((row) => row.kind === "m" ? { kind: "message" as const, chat: row.a, id: row.b } : row.kind === "c" ? { kind: "chat" as const, chat: row.a } : { kind: "memory" as const, dog: row.a, path: row.b }),
  remove: (keys: readonly IndexOutboxKey[]): void => {
    if (!keys.length) return;
    transaction((database) => {
      const remove = statement(database, "DELETE FROM search_index_outbox WHERE kind = ? AND a = ? AND b = ?");
      for (const key of keys) remove.run(...outboxRow(key));
    });
  },
  clear: (): void => void statement(db(), "DELETE FROM search_index_outbox").run(),
};

export const indexCoverageTable = {
  read: (home: string): Array<{ chat: string; target: string }> =>
    statement(db(), "SELECT chat, target FROM search_index_coverage WHERE home = ?").all(home) as Array<{ chat: string; target: string }>,
  add: (home: string, chat: string, targets: readonly string[]): void => transaction((database) => {
    const insert = statement(database, "INSERT OR IGNORE INTO search_index_coverage (home, chat, target) VALUES (?, ?, ?)");
    for (const target of targets) insert.run(home, chat, target);
  }),
  drop: (home: string, chat: string): void => void statement(db(), "DELETE FROM search_index_coverage WHERE home = ? AND chat = ?").run(home, chat),
  clear: (home: string): void => void statement(db(), "DELETE FROM search_index_coverage WHERE home = ?").run(home),
};

export function indexedMemoryFiles(botId: string): MemoryFileStat[] {
  const rows = statement(mirrorForRead(), "SELECT path, mtime_ms, bytes FROM memory_files WHERE bot_id = ?")
    .all(botId) as Array<{ path: string; mtime_ms: number; bytes: number }>;
  return rows.map((row) => ({ path: row.path, mtimeMs: row.mtime_ms, bytes: row.bytes }));
}

export function indexedMemoryTexts(botId: string): Map<string, string> {
  if (!messagesMirrorReady()) return new Map();
  const rows = statement(db(), "SELECT path, text FROM memory_files WHERE bot_id = ? ORDER BY path").all(botId) as Array<{ path: string; text: string }>;
  return new Map(rows.map((row) => [row.path, row.text]));
}

export interface MemoryHit {
  file: string;
  snippet: string;
  at: number;
}

type MemoryRow = { path: string; mtime_ms: number; snippet: string };

function memoryRead(query: string, botId: string, limit: number, mode: SearchMode, guard = ""): ReadQuery | null {
  const match = ftsQuery(query, mode);
  if (!match) return null;
  return {
    sql:
      "SELECT f.path, f.mtime_ms, " +
      `snippet(memory_fts, 0, '[', ']', '…', ${SNIPPET_TOKENS}) AS snippet ` +
      "FROM memory_fts JOIN memory_files f ON f.rowid = memory_fts.rowid " +
      `WHERE memory_fts MATCH ? AND f.bot_id = ?${guard} ` +
      (mode === "any" ? "AND f.path NOT IN ('MEMORY.md', 'memory/archive.md') AND f.path NOT LIKE 'memory/log/%' " : "") +
      "ORDER BY bm25(memory_fts), f.mtime_ms DESC LIMIT ?",
    params: [match, botId, limit],
  };
}

function memoryHits(rows: MemoryRow[]): MemoryHit[] {
  return rows.map((row) => ({ file: row.path, at: row.mtime_ms, snippet: row.snippet.replace(/\s+/g, " ").trim() }));
}

export function recallMemory(query: string, botId: string, limit = 12, mode: SearchMode = "all"): MemoryHit[] {
  return memoryHits(readHere<MemoryRow>(memoryRead(query, botId, limit, mode)));
}

export async function recallMemoryOffThread(query: string, botIds: readonly string[], limit = 12, mode: SearchMode = "all"): Promise<MemoryHit[][]> {
  const reads = botIds.map((botId) => memoryRead(query, botId, limit, mode, WITHIN_BUDGET));
  if (reads.some((read) => !read)) return botIds.map(() => []);
  return (await readAllOffThread(reads as ReadQuery[])).map((rows) => memoryHits(rows as MemoryRow[]));
}

export async function closeMessageSearch(): Promise<void> {
  const workers = [searchWorker, recallWorker, indexWorker].filter((worker) => worker !== null);
  searchWorker = null;
  recallWorker = null;
  indexWorker = null;
  if (workers.length) closingSearch = Promise.all([closingSearch, ...workers.map((worker) => worker.close())]).then(() => {});
  await closingSearch;
}

export function closeMessageDb(): void {
  if (windowWatch) clearInterval(windowWatch);
  windowWatch = null;
  arrived?.();
  arrived = null;
  mirrorArrival = Promise.resolve();
  mirrorPlace = "messages";
  windowOpenedAt = null;
  replyReserve.close();
  void closeMessageSearch();
  try {
    handle?.close();
  } catch {}
  handle = null;
  handlePath = null;
}

export const VACUUM_MIN_FREE_BYTES = 64 * 1024 * 1024;
export const VACUUM_ONLY_BELOW_DISK_FREE_BYTES = 3 * 1024 ** 3;

export function reclaimFreePages(diskFreeBytes: number, minFree = VACUUM_MIN_FREE_BYTES, onlyBelow = VACUUM_ONLY_BELOW_DISK_FREE_BYTES): number {
  if (diskFreeBytes >= onlyBelow) return 0;
  const database = db();
  if (mirrorPlace !== "messages") return 0;
  const pageSize = Number((statement(database, "PRAGMA mirror.page_size").get() as { page_size: number }).page_size);
  const pages = Number((statement(database, "PRAGMA mirror.page_count").get() as { page_count: number }).page_count);
  const free = Number((statement(database, "PRAGMA mirror.freelist_count").get() as { freelist_count: number }).freelist_count);
  const reclaimable = free * pageSize;
  if (reclaimable < minFree || diskFreeBytes < pages * pageSize) return 0;
  database.exec("VACUUM mirror");
  return reclaimable;
}
