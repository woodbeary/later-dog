import type { DatabaseSync } from "node:sqlite";
import { historyIdOk, jsonBytes, MAX_HISTORY_MESSAGE_BYTES } from "../../shared/history-object.ts";

export interface OutboxMessage {
  id: string;
  v: number;
  rowid: number | null;
  at: number;
  json: string | null;
}

export interface OutboxChat {
  threadId: string;
  messages: OutboxMessage[];
  chat: { v: number; cleared: boolean; leaf: string | null } | null;
}

export interface LocalHistoryStats {
  count: number;
  bytes: number;
  leaf: string | null;
}

export interface LocalHistoryRow {
  rowid: number;
  id: string;
  at: number;
  json: string;
}

export function ensureHistoryOutbox(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS history_outbox (
      thread_id TEXT NOT NULL,
      id TEXT NOT NULL,
      v INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY (thread_id, id)
    );
    CREATE TABLE IF NOT EXISTS history_outbox_chats (
      thread_id TEXT PRIMARY KEY,
      v INTEGER NOT NULL DEFAULT 1,
      cleared INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS history_coverage (
      thread_id TEXT PRIMARY KEY,
      count INTEGER NOT NULL,
      bytes INTEGER NOT NULL,
      at INTEGER NOT NULL
    );
  `);
  const columns = new Set((database.prepare("PRAGMA table_info(history_outbox)").all() as Array<{ name: string }>).map((row) => row.name));
  if (!columns.has("json")) database.exec("ALTER TABLE history_outbox ADD COLUMN json TEXT");
  if (!columns.has("at")) database.exec("ALTER TABLE history_outbox ADD COLUMN at INTEGER");
}

export function noteHistoryMessage(database: DatabaseSync, threadId: string, id: string, json: string, at: number): void {
  database.prepare("INSERT INTO history_outbox (thread_id, id, json, at) VALUES (?, ?, ?, ?) ON CONFLICT(thread_id, id) DO UPDATE SET v = v + 1, json = excluded.json, at = excluded.at")
    .run(threadId, id, json, Number.isFinite(at) ? at : 0);
}

export function noteHistoryChat(database: DatabaseSync, threadId: string, cleared: boolean): void {
  if (cleared) database.prepare("DELETE FROM history_outbox WHERE thread_id = ?").run(threadId);
  database.prepare(
    "INSERT INTO history_outbox_chats (thread_id, cleared) VALUES (?, ?) " +
    "ON CONFLICT(thread_id) DO UPDATE SET v = v + 1, cleared = MAX(cleared, excluded.cleared)",
  ).run(threadId, cleared ? 1 : 0);
  if (cleared) database.prepare("DELETE FROM history_coverage WHERE thread_id = ?").run(threadId);
}

export function outboxSize(database: DatabaseSync): number {
  const row = database.prepare("SELECT (SELECT COUNT(*) FROM history_outbox) + (SELECT COUNT(*) FROM history_outbox_chats) AS n").get() as { n: number };
  return Number(row.n);
}

export function pendingIds(database: DatabaseSync, threadId: string): Set<string> {
  return new Set((database.prepare("SELECT id FROM history_outbox WHERE thread_id = ?").all(threadId) as Array<{ id: string }>).map((row) => row.id));
}

export function outboxHolds(database: DatabaseSync, threadId: string): boolean {
  return database.prepare("SELECT 1 FROM history_outbox WHERE thread_id = ? UNION ALL SELECT 1 FROM history_outbox_chats WHERE thread_id = ? LIMIT 1").get(threadId, threadId) !== undefined;
}

export function takeOutbox(database: DatabaseSync, maxChats: number, maxMessages: number, skip: ReadonlySet<string>, only?: string, onlyPresent = false): OutboxChat[] {
  const chats = new Map<string, OutboxChat>();
  const chatOf = (threadId: string) => chats.get(threadId) ?? chats.set(threadId, { threadId, messages: [], chat: null }).get(threadId)!;
  const chatRows = (only === undefined
    ? database.prepare("SELECT thread_id, v, cleared FROM history_outbox_chats LIMIT ?").all(maxChats * 4)
    : database.prepare("SELECT thread_id, v, cleared FROM history_outbox_chats WHERE thread_id = ?").all(only)) as Array<{ thread_id: string; v: number; cleared: number }>;
  for (const row of chatRows) {
    if (skip.has(row.thread_id) || (chats.size >= maxChats && !chats.has(row.thread_id))) continue;
    const leaf = database.prepare("SELECT active_leaf_id FROM thread_state WHERE thread_id = ?").get(row.thread_id) as { active_leaf_id: string | null } | undefined;
    if (onlyPresent && !leaf && row.cleared !== 1) continue;
    chatOf(row.thread_id).chat = { v: Number(row.v), cleared: row.cleared === 1, leaf: leaf?.active_leaf_id ?? null };
  }
  const threads = (only === undefined
    ? database.prepare("SELECT DISTINCT thread_id FROM history_outbox LIMIT ?").all(maxChats * 4)
    : database.prepare("SELECT DISTINCT thread_id FROM history_outbox WHERE thread_id = ?").all(only)) as Array<{ thread_id: string }>;
  const pending = database.prepare(
    "SELECT o.id, o.v, m.rowid AS rowid, COALESCE(o.at, m.at) AS at, COALESCE(o.json, m.json) AS json FROM history_outbox o LEFT JOIN messages m ON m.thread_id = o.thread_id AND m.id = o.id " +
    `WHERE o.thread_id = ?${onlyPresent ? " AND (m.rowid IS NOT NULL OR o.json IS NOT NULL)" : ""} ORDER BY m.rowid IS NULL, m.rowid, o.rowid LIMIT ?`,
  );
  for (const { thread_id: threadId } of threads) {
    if (skip.has(threadId) || (chats.size >= maxChats && !chats.has(threadId))) continue;
    const rows = pending.all(threadId, maxMessages) as Array<{ id: string; v: number; rowid: number | null; at: number | null; json: string | null }>;
    chatOf(threadId).messages = rows.map((row) => ({ id: row.id, v: Number(row.v), rowid: row.rowid, at: Number(row.at ?? 0), json: row.json }));
  }
  return [...chats.values()];
}

export function settleOutbox(database: DatabaseSync, chat: OutboxChat): void {
  const drop = database.prepare("DELETE FROM history_outbox WHERE thread_id = ? AND id = ? AND v = ?");
  for (const message of chat.messages) drop.run(chat.threadId, message.id, message.v);
  if (chat.chat) {
    database.prepare("DELETE FROM history_outbox_chats WHERE thread_id = ? AND v = ?").run(chat.threadId, chat.chat.v);
    if (!chat.chat.cleared) return;
    const reborn = database.prepare("SELECT 1 FROM messages WHERE thread_id = ? LIMIT 1").get(chat.threadId);
    if (reborn) {
      const rows = database.prepare("SELECT id, json, at FROM messages WHERE thread_id = ?").all(chat.threadId) as Array<{ id: string; json: string; at: number }>;
      for (const row of rows) noteHistoryMessage(database, chat.threadId, row.id, row.json, Number(row.at));
    }
  }
}

export function localHistoryStats(database: DatabaseSync, threadId: string): LocalHistoryStats {
  const row = database.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(LENGTH(json)), 0) AS bytes FROM messages WHERE thread_id = ?").get(threadId) as { n: number; bytes: number };
  const leaf = database.prepare("SELECT active_leaf_id FROM thread_state WHERE thread_id = ?").get(threadId) as { active_leaf_id: string | null } | undefined;
  return { count: Number(row.n), bytes: Number(row.bytes), leaf: leaf?.active_leaf_id ?? null };
}

export function localHistoryPage(database: DatabaseSync, threadId: string, afterRowid: number, limit: number): LocalHistoryRow[] {
  return (database.prepare("SELECT rowid, id, at, json FROM messages WHERE thread_id = ? AND rowid > ? ORDER BY rowid LIMIT ?")
    .all(threadId, afterRowid, limit) as Array<{ rowid: number; id: string; at: number; json: string }>)
    .map((row) => ({ rowid: Number(row.rowid), id: row.id, at: Number(row.at), json: row.json }));
}

export function localHistoryThreads(database: DatabaseSync): string[] {
  return (database.prepare("SELECT thread_id FROM thread_state UNION SELECT DISTINCT thread_id FROM messages").all() as Array<{ thread_id: string }>)
    .map((row) => row.thread_id);
}

export function chatsAwaitingClear(database: DatabaseSync): Set<string> {
  return new Set((database.prepare("SELECT thread_id FROM history_outbox_chats WHERE cleared = 1").all() as Array<{ thread_id: string }>).map((row) => row.thread_id));
}

export function coveredHistory(database: DatabaseSync): Map<string, { count: number; bytes: number }> {
  const rows = database.prepare("SELECT thread_id, count, bytes FROM history_coverage").all() as Array<{ thread_id: string; count: number; bytes: number }>;
  return new Map(rows.map((row) => [row.thread_id, { count: Number(row.count), bytes: Number(row.bytes) }]));
}

export function isCovered(database: DatabaseSync, threadId: string): boolean {
  return database.prepare("SELECT 1 FROM history_coverage WHERE thread_id = ?").get(threadId) !== undefined;
}

export function markCovered(database: DatabaseSync, threadId: string, stats: { count: number; bytes: number }, at: number): void {
  database.prepare("INSERT INTO history_coverage (thread_id, count, bytes, at) VALUES (?, ?, ?, ?) ON CONFLICT(thread_id) DO UPDATE SET count = excluded.count, bytes = excluded.bytes, at = excluded.at")
    .run(threadId, stats.count, stats.bytes, at);
}

export interface MirrorResult {
  added: number;
  replaced: number;
  requeued: number;
  rewritten: boolean;
}

export function objectSendable(row: { id: string; json: string }): boolean {
  return historyIdOk(row.id) && jsonBytes(row.json) <= MAX_HISTORY_MESSAGE_BYTES;
}

export function mirrorObject(
  database: DatabaseSync,
  threadId: string,
  rows: ReadonlyArray<{ id: string; at: number; json: string }>,
  leaf: string | null,
  { objectOrder }: { objectOrder: boolean },
): MirrorResult {
  const local = database.prepare("SELECT rowid, id, at, json FROM messages WHERE thread_id = ? ORDER BY rowid").all(threadId) as Array<{ rowid: number; id: string; at: number; json: string }>;
  const pending = new Set((database.prepare("SELECT id FROM history_outbox WHERE thread_id = ?").all(threadId) as Array<{ id: string }>).map((row) => row.id));
  const chatPending = database.prepare("SELECT 1 FROM history_outbox_chats WHERE thread_id = ?").get(threadId) !== undefined;
  const inObject = new Set(rows.map((row) => row.id));
  const localById = new Map(local.map((row) => [row.id, row]));
  const anchored = new Map<string | null, Array<{ id: string; at: number; json: string }>>();
  const unsent: Array<{ id: string; at: number; json: string }> = [];
  let requeued = 0;
  let anchor: string | null = null;
  for (const row of local) {
    if (inObject.has(row.id)) { anchor = row.id; continue; }
    if (objectOrder && objectSendable(row) && !pending.has(row.id)) {
      noteHistoryMessage(database, threadId, row.id, row.json, row.at);
      requeued += 1;
    }
    if ((pending.has(row.id) || objectOrder) && objectSendable(row)) { unsent.push(row); continue; }
    const list = anchored.get(anchor) ?? [];
    list.push(row);
    anchored.set(anchor, list);
  }
  const chosen = (row: { id: string; at: number; json: string }) => {
    const mine = localById.get(row.id);
    return mine && pending.has(row.id) ? mine : row;
  };
  const desired: Array<{ id: string; at: number; json: string }> = [];
  if (objectOrder) {
    desired.push(...(anchored.get(null) ?? []));
    for (const row of rows) desired.push(chosen(row), ...(anchored.get(row.id) ?? []));
    desired.push(...unsent);
  } else {
    const objectById = new Map(rows.map((row) => [row.id, row]));
    const after = new Map<string | null, Array<{ id: string; at: number; json: string }>>();
    let held: string | null = null;
    for (const row of rows) {
      if (localById.has(row.id)) { held = row.id; continue; }
      const list = after.get(held) ?? [];
      list.push(row);
      after.set(held, list);
    }
    desired.push(...(after.get(null) ?? []));
    for (const row of local) {
      const theirs = objectById.get(row.id);
      desired.push(theirs ? chosen(theirs) : row, ...(after.get(row.id) ?? []));
    }
  }
  const values = (row: { id: string; at: number; json: string }) => {
    const message = parsed(row.json);
    return [threadId, row.id, row.at, message.role, message.kind, message.text, row.json] as const;
  };
  const append = database.prepare("INSERT INTO messages (thread_id, id, at, role, kind, text, json) VALUES (?, ?, ?, ?, ?, ?, ?)");
  const replace = database.prepare("UPDATE messages SET at = ?, role = ?, kind = ?, text = ?, json = ? WHERE thread_id = ? AND id = ?");
  const kept = local;
  const prefix = kept.length <= desired.length && kept.every((row, index) => desired[index]!.id === row.id);
  let added = 0;
  let replaced = 0;
  let rewritten = false;
  if (prefix) {
    for (let index = 0; index < kept.length; index += 1) {
      const want = desired[index]!;
      if (want.json === kept[index]!.json) continue;
      const [, , wantAt, role, kind, text, json] = values(want);
      replace.run(wantAt, role, kind, text, json, threadId, want.id);
      replaced += 1;
    }
    for (const row of desired.slice(kept.length)) {
      append.run(...values(row));
      added += 1;
    }
  } else {
    rewritten = true;
    database.prepare("DELETE FROM messages WHERE thread_id = ?").run(threadId);
    for (const row of desired) {
      append.run(...values(row));
      const before = localById.get(row.id);
      if (!before) added += 1;
      else if (before.json !== row.json) replaced += 1;
    }
  }
  if (!chatPending && leaf !== null) {
    database.prepare("INSERT INTO thread_state (thread_id, active_leaf_id) VALUES (?, ?) ON CONFLICT(thread_id) DO UPDATE SET active_leaf_id = excluded.active_leaf_id").run(threadId, leaf);
  }
  return { added, replaced, requeued, rewritten };
}

function parsed(json: string): { role: string; kind: string; text: string | null } {
  const message = JSON.parse(json) as { role?: unknown; kind?: unknown; text?: unknown };
  return {
    role: typeof message.role === "string" ? message.role : "bot",
    kind: typeof message.kind === "string" ? message.kind : "text",
    text: typeof message.text === "string" ? message.text : null,
  };
}

export function clearCoverageOutside(database: DatabaseSync, covers: (threadId: string) => boolean): number {
  const rows = database.prepare("SELECT thread_id FROM history_coverage").all() as Array<{ thread_id: string }>;
  const drop = database.prepare("DELETE FROM history_coverage WHERE thread_id = ?");
  let dropped = 0;
  for (const { thread_id: threadId } of rows) {
    if (covers(threadId)) continue;
    drop.run(threadId);
    dropped += 1;
  }
  return dropped;
}
