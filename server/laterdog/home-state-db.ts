import { existsSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

export const HOME_STATE_FILE = "home-state.db";
export const MESSAGES_WINDOW_FILE = "messages-window.db";
export const MESSAGES_LATER_ENV = "LATERDOG_MESSAGES_LATER";

export const STATE_TABLES = [
  "chat_followups",
  "command_receipts",
  "search_index_outbox",
  "search_index_coverage",
  "native_runs",
  "native_run_events",
  "native_run_items",
  "native_run_retention",
  "history_outbox",
  "history_outbox_chats",
  "history_coverage",
] as const;

export type MirrorPlace = "messages" | "window";

export interface MovedRows {
  tables: number;
  rows: number;
}

export interface WindowMerge {
  messages: number;
  chats: number;
  memoryFiles: number;
  drops: number;
}

export function ensureStateMeta(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS main.state_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS main.mirror_window_drops (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL,
      a TEXT NOT NULL,
      b TEXT NOT NULL DEFAULT ''
    );
  `);
}

export function messagesComeLater(env: NodeJS.ProcessEnv, messagesFile: string): boolean {
  return env[MESSAGES_LATER_ENV] === "1" && !existsSync(messagesFile);
}

const tableIn = (database: DatabaseSync, schema: string, table: string): boolean =>
  database.prepare(`SELECT 1 FROM ${schema}.sqlite_master WHERE type = 'table' AND name = ?`).get(table) !== undefined;

const columnsOf = (database: DatabaseSync, schema: string, table: string): string[] =>
  (database.prepare(`PRAGMA ${schema}.table_info(${table})`).all() as Array<{ name: string }>).map((row) => row.name);

function sharedColumns(database: DatabaseSync, from: string, to: string, table: string): string {
  const there = new Set(columnsOf(database, from, table));
  return columnsOf(database, to, table).filter((name) => there.has(name)).map((name) => `"${name}"`).join(", ");
}

function copyTables(database: DatabaseSync, from: string, to: string, verb: "INSERT OR IGNORE" | "INSERT OR REPLACE"): MovedRows {
  let rows = 0;
  let tables = 0;
  for (const table of STATE_TABLES) {
    if (!tableIn(database, from, table) || !tableIn(database, to, table)) continue;
    const columns = sharedColumns(database, from, to, table);
    if (!columns) continue;
    const count = Number((database.prepare(`SELECT COUNT(*) AS n FROM ${from}.${table}`).get() as { n: number }).n);
    if (count === 0) continue;
    database.exec(`${verb} INTO ${to}.${table} (${columns}) SELECT ${columns} FROM ${from}.${table} ORDER BY rowid`);
    rows += count;
    tables += 1;
  }
  return { tables, rows };
}

function emptyTables(database: DatabaseSync, schema: string): void {
  for (const table of STATE_TABLES) if (tableIn(database, schema, table)) database.exec(`DELETE FROM ${schema}.${table}`);
}

function inTransaction<T>(database: DatabaseSync, work: () => T): T {
  database.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    database.exec("COMMIT");
    return result;
  } catch (error) {
    try { database.exec("ROLLBACK"); } catch {}
    throw error;
  }
}

export function moveStateIn(database: DatabaseSync, from = "mirror"): MovedRows {
  const moved = inTransaction(database, () => {
    const copied = copyTables(database, from, "main", "INSERT OR IGNORE");
    database.prepare("INSERT INTO main.state_meta (key, value) VALUES ('moved', ?) ON CONFLICT(key) DO NOTHING").run(String(Date.now()));
    return copied;
  });
  if (moved.rows) inTransaction(database, () => emptyTables(database, from));
  return moved;
}

export function moveStateBack(database: DatabaseSync, to = "mirror"): MovedRows {
  return inTransaction(database, () => {
    emptyTables(database, to);
    return copyTables(database, "main", to, "INSERT OR REPLACE");
  });
}

export function noteWindowDrop(database: DatabaseSync, kind: "chat" | "memory", a: string, b = ""): void {
  database.prepare("INSERT INTO main.mirror_window_drops (kind, a, b) VALUES (?, ?, ?)").run(kind === "chat" ? "c" : "f", a, b);
}

export function mergeWindow(messagesFile: string, windowFile: string, stateFile: string): WindowMerge {
  const merged: WindowMerge = { messages: 0, chats: 0, memoryFiles: 0, drops: 0 };
  if (!existsSync(windowFile)) return merged;
  const database = new DatabaseSync(messagesFile);
  try {
    database.exec("PRAGMA journal_mode = WAL");
    database.prepare("ATTACH DATABASE ? AS window").run(windowFile);
    database.prepare("ATTACH DATABASE ? AS state").run(stateFile);
    const hasDrops = tableIn(database, "state", "mirror_window_drops");
    inTransaction(database, () => {
      if (hasDrops) {
        const drops = database.prepare("SELECT kind, a, b FROM state.mirror_window_drops ORDER BY seq").all() as Array<{ kind: string; a: string; b: string }>;
        for (const drop of drops) {
          if (drop.kind === "c") {
            database.prepare("DELETE FROM main.messages WHERE thread_id = ?").run(drop.a);
            database.prepare("DELETE FROM main.thread_state WHERE thread_id = ?").run(drop.a);
          } else {
            database.prepare("DELETE FROM main.memory_files WHERE bot_id = ? AND path = ?").run(drop.a, drop.b);
          }
        }
        merged.drops = drops.length;
      }
      if (tableIn(database, "window", "messages")) {
        merged.messages = Number(database.prepare(
          "INSERT INTO main.messages (thread_id, id, at, role, kind, text, json) SELECT thread_id, id, at, role, kind, text, json FROM window.messages WHERE true ORDER BY rowid " +
          "ON CONFLICT(thread_id, id) DO UPDATE SET at = excluded.at, role = excluded.role, kind = excluded.kind, text = excluded.text, json = excluded.json",
        ).run().changes);
      }
      if (tableIn(database, "window", "thread_state")) {
        merged.chats = Number(database.prepare(
          "INSERT INTO main.thread_state (thread_id, active_leaf_id) SELECT thread_id, active_leaf_id FROM window.thread_state WHERE true " +
          "ON CONFLICT(thread_id) DO UPDATE SET active_leaf_id = excluded.active_leaf_id",
        ).run().changes);
      }
      if (tableIn(database, "window", "memory_files")) {
        merged.memoryFiles = Number(database.prepare(
          "INSERT INTO main.memory_files (bot_id, path, text, mtime_ms, bytes) SELECT bot_id, path, text, mtime_ms, bytes FROM window.memory_files WHERE true " +
          "ON CONFLICT(bot_id, path) DO UPDATE SET text = excluded.text, mtime_ms = excluded.mtime_ms, bytes = excluded.bytes",
        ).run().changes);
      }
    });
    if (hasDrops) database.exec("DELETE FROM state.mirror_window_drops");
  } finally {
    database.close();
  }
  for (const suffix of ["", "-wal", "-shm"]) rmSync(`${windowFile}${suffix}`, { force: true });
  return merged;
}
