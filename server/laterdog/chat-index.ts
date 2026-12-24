import { chmodSync, closeSync, mkdirSync, openSync, renameSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { isSuggestedSkillCard } from "../../shared/skill-request.ts";
import { requestNeedsInput } from "../guarded-requests.ts";

export const CHAT_INDEX_MODES = ["off", "compare", "on"] as const;
export type ChatIndexMode = (typeof CHAT_INDEX_MODES)[number];

export interface IndexedMessage {
  id: string;
  at: number;
  role?: string;
  kind?: string;
  text?: string | null;
  peerAsk?: unknown;
  from?: { botId?: string } | null;
  requestPending?: boolean;
  requestCancelled?: boolean;
  needsYou?: { status?: string } | null;
  sender?: { id?: string } | null;
  card?: object | null;
  attachments?: Array<{ path?: string }>;
  webhookPost?: boolean;
  ownersRoutine?: boolean;
  routineRun?: object | null;
}

export interface IndexedCard {
  threadId: string;
  json: string;
}

export interface ThreadLatestRow {
  threadId: string;
  messageId: string;
  at: number;
  head: string;
}

const ATTACHMENT_URL = /\/api\/attachments\/([^"'\\\s?#)<>]+)/g;
const HEAD_CHARS = 400;
const TAIL_ROWS = 200;
const TAIL_BYTES = 16_000_000;

function attachmentNames(message: IndexedMessage, json: string): Set<string> {
  const names = new Set<string>();
  for (const attachment of message.attachments ?? []) {
    const path = typeof attachment?.path === "string" ? attachment.path : "";
    const name = path.split("/").filter(Boolean).at(-1);
    if (name) names.add(name);
  }
  for (const match of json.matchAll(ATTACHMENT_URL)) names.add(match[1]!);
  return names;
}

function codePoints(text: string): number {
  let surrogates = 0;
  for (let index = 0; index < text.length; index += 1) {
    const unit = text.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) surrogates += 1;
  }
  return text.length - surrogates;
}

function personText(message: IndexedMessage): boolean {
  return message.role === "user" && message.kind === "text" && (message.peerAsk === undefined || message.peerAsk === null);
}

function answeredCard(message: IndexedMessage): boolean {
  const card = message.card as { answered?: unknown; answeredText?: unknown } | null | undefined;
  return Boolean(card) && (Boolean(card!.answered) || Boolean(card!.answeredText));
}

export function ownerLine(message: IndexedMessage, json: string): string | null {
  if (message.kind === "routine.run") return json;
  if (message.role !== "user" && !answeredCard(message) && !message.webhookPost) return null;
  return JSON.stringify({
    id: message.id,
    at: message.at,
    role: message.role,
    kind: message.kind,
    ...(message.peerAsk !== undefined && message.peerAsk !== null ? { peerAsk: message.peerAsk ? true : message.peerAsk } : {}),
    ...(message.sender ? { sender: message.sender } : {}),
    ...(message.ownersRoutine !== undefined ? { ownersRoutine: message.ownersRoutine } : {}),
    ...(message.webhookPost !== undefined ? { webhookPost: message.webhookPost } : {}),
    ...(message.card && answeredCard(message) ? { card: message.card } : {}),
  });
}

export function openForWork(message: IndexedMessage): boolean {
  const card = message.card as { answered?: unknown; dismissed?: unknown; expired?: unknown } | null | undefined;
  return requestNeedsInput(message as never) || message.needsYou?.status === "waiting" ||
    Boolean(message.kind === "options" && card && !card.answered && !card.dismissed && !card.expired && !isSuggestedSkillCard(message.card as { skillRequest?: unknown }));
}

function openCard(message: IndexedMessage): boolean {
  if (message.kind !== "options" || !message.card) return false;
  const card = message.card as { answered?: unknown; autoAnswerAt?: unknown };
  return card.answered === undefined || card.answered === null || card.autoAnswerAt !== undefined && card.autoAnswerAt !== null;
}

export class ChatIndex {
  private readonly database: DatabaseSync;
  private readonly statements = new Map<string, StatementSync>();

  constructor(file: string) {
    if (file !== ":memory:") {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
      closeSync(openSync(file, "a", 0o600));
      try { chmodSync(file, 0o600); } catch {}
    }
    this.database = ChatIndex.open(file);
    this.database.exec("PRAGMA journal_mode = WAL");
    this.database.exec("PRAGMA synchronous = NORMAL");
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS chats (
        thread_id TEXT PRIMARY KEY,
        latest_at INTEGER,
        latest_person_at INTEGER,
        fed INTEGER NOT NULL DEFAULT 0,
        count INTEGER NOT NULL DEFAULT 0,
        bytes INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS tails (
        thread_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        id TEXT NOT NULL,
        json TEXT NOT NULL,
        PRIMARY KEY (thread_id, id)
      );
      CREATE INDEX IF NOT EXISTS tails_order ON tails (thread_id, seq);
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS senders (
        thread_id TEXT PRIMARY KEY,
        sender TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS leaves (
        thread_id TEXT PRIMARY KEY,
        leaf TEXT
      );
      CREATE TABLE IF NOT EXISTS seen (
        thread_id TEXT NOT NULL,
        id TEXT NOT NULL,
        len INTEGER NOT NULL,
        PRIMARY KEY (thread_id, id)
      );
      CREATE TABLE IF NOT EXISTS marks (
        thread_id TEXT NOT NULL,
        id TEXT NOT NULL,
        mark TEXT NOT NULL,
        PRIMARY KEY (thread_id, mark, id)
      );
      CREATE TABLE IF NOT EXISTS cards (
        thread_id TEXT NOT NULL,
        id TEXT NOT NULL,
        json TEXT NOT NULL,
        PRIMARY KEY (thread_id, id)
      );
      CREATE TABLE IF NOT EXISTS refs (
        name TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        PRIMARY KEY (name, thread_id)
      );
      CREATE TABLE IF NOT EXISTS open_lines (
        thread_id TEXT NOT NULL,
        id TEXT NOT NULL,
        ord INTEGER NOT NULL,
        PRIMARY KEY (thread_id, id)
      );
      CREATE TABLE IF NOT EXISTS owner_lines (
        thread_id TEXT NOT NULL,
        id TEXT NOT NULL,
        json TEXT NOT NULL,
        PRIMARY KEY (thread_id, id)
      );
      CREATE TABLE IF NOT EXISTS bot_said (
        thread_id TEXT NOT NULL,
        from_bot TEXT NOT NULL,
        id TEXT NOT NULL,
        at INTEGER NOT NULL,
        head TEXT NOT NULL,
        PRIMARY KEY (thread_id, from_bot)
      );
    `);
    const shape = `tail:${TAIL_ROWS}:${TAIL_BYTES}:owner-lines:open-lines`;
    const kept = (this.database.prepare("SELECT value FROM meta WHERE key = 'shape'").get() as { value: string } | undefined)?.value;
    if (kept !== shape) {
      const held = this.database.prepare("SELECT 1 FROM tails LIMIT 1").get() !== undefined;
      this.database.exec("DELETE FROM tails; DELETE FROM leaves; DELETE FROM owner_lines; DELETE FROM open_lines; UPDATE chats SET fed = 0");
      this.database.prepare("INSERT INTO meta (key, value) VALUES ('shape', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(shape);
      if (held) this.database.exec("VACUUM");
    }
  }

  private static open(file: string): DatabaseSync {
    const database = new DatabaseSync(file);
    let whole = false;
    try {
      whole = (database.prepare("PRAGMA quick_check").get() as { quick_check?: string } | undefined)?.quick_check === "ok";
    } catch {}
    if (whole || file === ":memory:") return database;
    database.close();
    for (const suffix of ["", "-wal", "-shm"]) {
      try { renameSync(`${file}${suffix}`, `${file}.damaged-${Date.now()}${suffix}`); } catch {}
    }
    return new DatabaseSync(file);
  }

  private statement(sql: string): StatementSync {
    let prepared = this.statements.get(sql);
    if (!prepared) this.statements.set(sql, prepared = this.database.prepare(sql));
    return prepared;
  }

  private within<T>(work: () => T): T {
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.database.exec("COMMIT");
      return result;
    } catch (error) {
      try { this.database.exec("ROLLBACK"); } catch {}
      throw error;
    }
  }

  note(threadId: string, message: IndexedMessage, json: string): void {
    this.within(() => this.noteOne(threadId, message, json));
  }

  private noteOne(threadId: string, message: IndexedMessage, json: string): void {
    const at = Number.isFinite(message.at) ? message.at : 0;
    this.statement(
      "INSERT INTO chats (thread_id, latest_at, latest_person_at) VALUES (?, ?, ?) ON CONFLICT(thread_id) DO UPDATE SET " +
      "latest_at = MAX(COALESCE(latest_at, excluded.latest_at), excluded.latest_at), " +
      "latest_person_at = CASE WHEN excluded.latest_person_at IS NULL THEN latest_person_at ELSE MAX(COALESCE(latest_person_at, excluded.latest_person_at), excluded.latest_person_at) END",
    ).run(threadId, at, personText(message) ? at : null);
    const len = codePoints(json);
    const before = this.statement("SELECT len FROM seen WHERE thread_id = ? AND id = ?").get(threadId, message.id) as { len: number } | undefined;
    if (!before || before.len !== len) {
      this.statement("INSERT INTO seen (thread_id, id, len) VALUES (?, ?, ?) ON CONFLICT(thread_id, id) DO UPDATE SET len = excluded.len").run(threadId, message.id, len);
      this.statement("UPDATE chats SET count = count + ?, bytes = bytes + ? WHERE thread_id = ?").run(before ? 0 : 1, len - (before?.len ?? 0), threadId);
    }
    if (before) this.statement("UPDATE tails SET json = ? WHERE thread_id = ? AND id = ?").run(json, threadId, message.id);
    else this.appendTail(threadId, message.id, json);
    const sender = message.sender?.id;
    if (!before && message.role === "user" && (message.peerAsk === undefined || message.peerAsk === null) && typeof sender === "string") {
      this.statement("INSERT INTO senders (thread_id, sender) VALUES (?, ?) ON CONFLICT(thread_id) DO UPDATE SET sender = excluded.sender").run(threadId, sender);
    }
    this.mark(threadId, message.id, "waiting", message.needsYou?.status === "waiting");
    this.mark(threadId, message.id, "request", message.role === "user" && message.requestPending === true && message.requestCancelled !== true);
    if (openCard(message)) this.statement("INSERT INTO cards (thread_id, id, json) VALUES (?, ?, ?) ON CONFLICT(thread_id, id) DO UPDATE SET json = excluded.json").run(threadId, message.id, json);
    else this.statement("DELETE FROM cards WHERE thread_id = ? AND id = ?").run(threadId, message.id);
    for (const name of attachmentNames(message, json)) this.statement("INSERT OR IGNORE INTO refs (name, thread_id) VALUES (?, ?)").run(name, threadId);
    if (openForWork(message)) {
      const ord = Number((this.statement("SELECT count FROM chats WHERE thread_id = ?").get(threadId) as { count: number } | undefined)?.count ?? 0);
      this.statement("INSERT INTO open_lines (thread_id, id, ord) VALUES (?, ?, ?) ON CONFLICT(thread_id, id) DO NOTHING").run(threadId, message.id, ord);
    } else if (before) this.statement("DELETE FROM open_lines WHERE thread_id = ? AND id = ?").run(threadId, message.id);
    const owner = ownerLine(message, json);
    if (owner) this.statement("INSERT INTO owner_lines (thread_id, id, json) VALUES (?, ?, ?) ON CONFLICT(thread_id, id) DO UPDATE SET json = excluded.json").run(threadId, message.id, owner);
    else if (before) this.statement("DELETE FROM owner_lines WHERE thread_id = ? AND id = ?").run(threadId, message.id);
    if (message.role === "bot" && message.kind === "text" && typeof message.text === "string") {
      const fromBot = typeof message.from?.botId === "string" ? message.from.botId : "";
      this.statement(
        "INSERT INTO bot_said (thread_id, from_bot, id, at, head) VALUES (?, ?, ?, ?, ?) ON CONFLICT(thread_id, from_bot) DO UPDATE SET " +
        "id = CASE WHEN excluded.at >= at THEN excluded.id ELSE id END, head = CASE WHEN excluded.at >= at THEN excluded.head ELSE head END, at = MAX(at, excluded.at)",
      ).run(threadId, fromBot, message.id, at, message.text.slice(0, HEAD_CHARS));
    }
  }

  private appendTail(threadId: string, id: string, json: string): void {
    const top = this.statement("SELECT COALESCE(MAX(seq), 0) AS top FROM tails WHERE thread_id = ?").get(threadId) as { top: number };
    this.statement("INSERT INTO tails (thread_id, seq, id, json) VALUES (?, ?, ?, ?) ON CONFLICT(thread_id, id) DO UPDATE SET json = excluded.json").run(threadId, Number(top.top) + 1, id, json);
    this.trimTail(threadId);
  }

  private trimTail(threadId: string): void {
    const rows = this.statement("SELECT seq, LENGTH(json) AS len FROM tails WHERE thread_id = ? ORDER BY seq DESC").all(threadId) as Array<{ seq: number; len: number }>;
    let bytes = 0;
    let keep = 0;
    for (const row of rows) {
      if (keep >= TAIL_ROWS || (keep > 0 && bytes + Number(row.len) > TAIL_BYTES)) break;
      bytes += Number(row.len);
      keep += 1;
    }
    if (keep < rows.length) this.statement("DELETE FROM tails WHERE thread_id = ? AND seq <= ?").run(threadId, rows[keep]!.seq);
  }

  lastSender(threadId: string): string | undefined {
    return (this.statement("SELECT sender FROM senders WHERE thread_id = ?").get(threadId) as { sender: string } | undefined)?.sender;
  }

  setLeaf(threadId: string, leaf: string | null): void {
    this.statement("INSERT INTO leaves (thread_id, leaf) VALUES (?, ?) ON CONFLICT(thread_id) DO UPDATE SET leaf = excluded.leaf").run(threadId, leaf);
  }

  replaceTail(threadId: string, rows: ReadonlyArray<{ id: string; json: string }>, leaf: string | null): void {
    this.within(() => {
      this.statement("DELETE FROM tails WHERE thread_id = ?").run(threadId);
      rows.forEach((row, index) => this.statement("INSERT OR REPLACE INTO tails (thread_id, seq, id, json) VALUES (?, ?, ?, ?)").run(threadId, index + 1, row.id, row.json));
      this.trimTail(threadId);
      this.setLeaf(threadId, leaf);
    });
  }

  tailWithoutLeaf(threadId: string, limit: number, partial = false): { rows: string[]; hasMore: boolean; leaf: string | null } | null {
    if (!this.isFed(threadId)) return null;
    const total = this.stats(threadId).count;
    const known = this.statement("SELECT leaf FROM leaves WHERE thread_id = ?").get(threadId) as { leaf: string | null } | undefined;
    const kept = this.statement("SELECT json FROM tails WHERE thread_id = ? ORDER BY seq DESC LIMIT ?").all(threadId, limit) as Array<{ json: string }>;
    if (!partial && kept.length < Math.min(limit, total)) return null;
    return { rows: kept.reverse().map((row) => row.json), hasMore: total > kept.length, leaf: known?.leaf ?? null };
  }

  tail(threadId: string, limit: number, partial = false): { rows: string[]; hasMore: boolean; leaf: string | null } | null {
    const total = this.stats(threadId).count;
    const known = this.statement("SELECT leaf FROM leaves WHERE thread_id = ?").get(threadId) as { leaf: string | null } | undefined;
    if (total === 0 || !known || known.leaf === null) return null;
    const kept = this.statement("SELECT json FROM tails WHERE thread_id = ? ORDER BY seq DESC LIMIT ?").all(threadId, limit) as Array<{ json: string }>;
    if (!partial && kept.length < Math.min(limit, total)) return null;
    return { rows: kept.reverse().map((row) => row.json), hasMore: total > kept.length, leaf: known.leaf };
  }

  private mark(threadId: string, id: string, mark: string, on: boolean): void {
    if (on) this.statement("INSERT OR IGNORE INTO marks (thread_id, id, mark) VALUES (?, ?, ?)").run(threadId, id, mark);
    else this.statement("DELETE FROM marks WHERE thread_id = ? AND mark = ? AND id = ?").run(threadId, mark, id);
  }

  feed(threadId: string, rows: ReadonlyArray<{ json: string }>): void {
    this.within(() => {
      for (const row of rows) this.noteOne(threadId, JSON.parse(row.json) as IndexedMessage, row.json);
    });
  }

  markFed(threadId: string): void {
    this.statement("INSERT INTO chats (thread_id, fed) VALUES (?, 1) ON CONFLICT(thread_id) DO UPDATE SET fed = 1").run(threadId);
  }

  forget(threadId: string): void {
    this.within(() => this.forgetOne(threadId));
  }

  private forgetOne(threadId: string): void {
    for (const table of ["chats", "seen", "tails", "leaves", "senders", "marks", "cards", "refs", "bot_said", "owner_lines", "open_lines"]) this.statement(`DELETE FROM ${table} WHERE thread_id = ?`).run(threadId);
  }

  isFed(threadId: string): boolean {
    return (this.statement("SELECT fed FROM chats WHERE thread_id = ?").get(threadId) as { fed: number } | undefined)?.fed === 1;
  }

  stats(threadId: string): { count: number; bytes: number } {
    const row = this.statement("SELECT count, bytes FROM chats WHERE thread_id = ?").get(threadId) as { count: number; bytes: number } | undefined;
    return { count: Number(row?.count ?? 0), bytes: Number(row?.bytes ?? 0) };
  }

  unfeed(threadId: string): void {
    this.statement("UPDATE chats SET fed = 0 WHERE thread_id = ?").run(threadId);
  }

  fedChats(): Set<string> {
    return new Set((this.statement("SELECT thread_id FROM chats WHERE fed = 1").all() as Array<{ thread_id: string }>).map((row) => row.thread_id));
  }

  latestAts(threadIds: readonly string[], person = false): Map<string, number> {
    const column = person ? "latest_person_at" : "latest_at";
    const read = this.statement(`SELECT ${column} AS at FROM chats WHERE thread_id = ?`);
    const out = new Map<string, number>();
    for (const threadId of new Set(threadIds)) {
      const row = read.get(threadId) as { at: number | null } | undefined;
      if (row && typeof row.at === "number" && Number.isFinite(row.at)) out.set(threadId, row.at);
    }
    return out;
  }

  has(threadId: string, mark: "waiting" | "request"): boolean {
    return this.statement("SELECT 1 FROM marks WHERE thread_id = ? AND mark = ? LIMIT 1").get(threadId, mark) !== undefined;
  }

  openCards(): IndexedCard[] {
    return (this.statement("SELECT thread_id, json FROM cards ORDER BY rowid").all() as Array<{ thread_id: string; json: string }>)
      .map((row) => ({ threadId: row.thread_id, json: row.json }));
  }

  openInLast(threadId: string, limit: number): boolean {
    const count = this.stats(threadId).count;
    return this.statement("SELECT 1 FROM open_lines WHERE thread_id = ? AND ord > ? LIMIT 1").get(threadId, count - limit) !== undefined;
  }

  ownerLines(threadId: string): string[] {
    return (this.statement("SELECT json FROM owner_lines WHERE thread_id = ? ORDER BY rowid").all(threadId) as Array<{ json: string }>).map((row) => row.json);
  }

  referencing(name: string): string[] {
    return (this.statement("SELECT thread_id FROM refs WHERE name = ?").all(name) as Array<{ thread_id: string }>).map((row) => row.thread_id);
  }

  latestSaidByBot(threadIds: readonly string[], botId: string, since: number, limit: number): ThreadLatestRow[] {
    const read = this.statement("SELECT id, at, head FROM bot_said WHERE thread_id = ? AND from_bot IN ('', ?) AND at >= ? ORDER BY at DESC LIMIT 1");
    const rows: ThreadLatestRow[] = [];
    for (const threadId of new Set(threadIds)) {
      const row = read.get(threadId, botId, since) as { id: string; at: number; head: string } | undefined;
      if (row) rows.push({ threadId, messageId: row.id, at: row.at, head: row.head.replace(/\s+/g, " ").trim() });
    }
    return rows.sort((left, right) => right.at - left.at).slice(0, limit);
  }

  close(): void {
    this.database.close();
  }
}
