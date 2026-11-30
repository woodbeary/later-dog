export const SESSION_READ_GENERATION = "session-read";
export const SESSION_TAIL_MAX_BYTES = 64 * 1024 * 1024;
export const SESSION_PART_MAX_BYTES = 1024 * 1024;
export const SESSION_READ_BYTES = 8 * 1024 * 1024;
const NAME = /^[\w-]{1,96}\.jsonl$/;
const HASH = /^[a-f0-9]{64}$/;

export interface SessionHead {
  size: number;
  hash: string;
  at: number;
}

export interface SessionAppend {
  name: string;
  from: number;
  bytes: Uint8Array;
  prefixHash: string | null;
  size: number;
  hash: string;
}

export type SessionAppendResult = { ok: true; head: SessionHead } | { ok: false; why: "bad_part" | "stale" | "too_big"; head: SessionHead | null };

export interface SessionTailPort {
  sessionHead(name: string): Promise<SessionHead | null>;
  appendSession(part: SessionAppend): Promise<SessionAppendResult>;
  readSession(name: string, from: number, limit: number): Promise<Uint8Array | null>;
}

interface Sql {
  exec(query: string, ...bindings: unknown[]): { toArray(): Record<string, unknown>[] };
}

export const validSessionName = (name: unknown): name is string => typeof name === "string" && NAME.test(name);

export function sessionTail(sql: Sql, now: () => number = Date.now): SessionTailPort {
  sql.exec(`CREATE TABLE IF NOT EXISTS session_files (name TEXT PRIMARY KEY, size INTEGER NOT NULL, hash TEXT NOT NULL, at INTEGER NOT NULL)`);
  sql.exec(`CREATE TABLE IF NOT EXISTS session_parts (name TEXT NOT NULL, offset INTEGER NOT NULL, bytes BLOB NOT NULL, PRIMARY KEY (name, offset))`);
  const head = (name: string): SessionHead | null => {
    const row = sql.exec("SELECT size, hash, at FROM session_files WHERE name = ?", name).toArray()[0];
    return row ? { size: Number(row.size), hash: String(row.hash), at: Number(row.at) } : null;
  };
  return {
    async sessionHead(name) {
      return validSessionName(name) ? head(name) : null;
    },
    async appendSession(part) {
      const held = validSessionName(part.name) ? head(part.name) : null;
      if (!validSessionName(part.name) || !Number.isSafeInteger(part.from) || part.from < 0 || !(part.bytes instanceof Uint8Array) ||
        part.bytes.byteLength === 0 || part.bytes.byteLength > SESSION_PART_MAX_BYTES || part.size !== part.from + part.bytes.byteLength ||
        !HASH.test(part.hash) || (part.from > 0 && (part.prefixHash === null || !HASH.test(part.prefixHash)))) return { ok: false, why: "bad_part", head: held };
      if (part.size > SESSION_TAIL_MAX_BYTES) return { ok: false, why: "too_big", head: held };
      if (part.from > 0 && (!held || held.size !== part.from || held.hash !== part.prefixHash)) return { ok: false, why: "stale", head: held };
      if (part.from === 0) sql.exec("DELETE FROM session_parts WHERE name = ?", part.name);
      sql.exec("INSERT OR REPLACE INTO session_parts (name, offset, bytes) VALUES (?, ?, ?)", part.name, part.from, part.bytes);
      const at = now();
      sql.exec("INSERT OR REPLACE INTO session_files (name, size, hash, at) VALUES (?, ?, ?, ?)", part.name, part.size, part.hash, at);
      return { ok: true, head: { size: part.size, hash: part.hash, at } };
    },
    async readSession(name, from, limit) {
      const held = validSessionName(name) ? head(name) : null;
      if (!held || !Number.isSafeInteger(from) || from < 0 || from > held.size) return null;
      const want = Math.min(Math.max(0, limit), SESSION_READ_BYTES, held.size - from);
      const out = new Uint8Array(want);
      let filled = 0;
      const rows = sql.exec("SELECT offset, bytes FROM session_parts WHERE name = ? AND offset + length(bytes) > ? AND offset < ? ORDER BY offset", name, from, from + want).toArray();
      for (const row of rows) {
        const offset = Number(row.offset);
        const bytes = new Uint8Array(row.bytes as ArrayBuffer);
        const start = Math.max(from, offset);
        const end = Math.min(from + want, offset + bytes.byteLength);
        if (start !== from + filled) return null;
        out.set(bytes.subarray(start - offset, end - offset), filled);
        filled += end - start;
      }
      return filled === want ? out : null;
    },
  };
}
