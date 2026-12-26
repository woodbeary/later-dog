import type { DatabaseSync } from "node:sqlite";

export interface SearchHit {
  threadId: string;
  messageId: string;
  at: number;
  role: string;
  kind: string;
  snippet: string;
  matchStart: number;
  matchLength: number;
  from?: string;
}

export function searchMessagesInDatabase(database: DatabaseSync, query: string, limit = 40, threadId?: string, chats?: readonly string[]): SearchHit[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  if (chats && !chats.length) return [];
  const pattern = `%${needle.replace(/([\\%_])/g, "\\$1")}%`;
  const scope = (threadId ? "thread_id = ? AND " : "") + (chats ? "thread_id IN (SELECT value FROM json_each(?)) AND " : "");
  const statement = database.prepare(
    "SELECT thread_id, id, at, role, kind, text, json_extract(json, '$.tool.name') AS tool_name, json_extract(json, '$.from.name') AS from_name FROM messages " +
      `WHERE ${scope}((kind = 'text' AND text IS NOT NULL AND lower(text) LIKE ? ESCAPE '\\') ` +
      "   OR (kind = 'activity' AND tool_name IS NOT NULL AND lower(tool_name) LIKE ? ESCAPE '\\')) " +
      "AND NOT (role = 'user' AND (json_extract(json, '$.fromRoutine') IS 1 OR json_extract(json, '$.ownersRoutine') IS 1)) " +
      "ORDER BY at DESC LIMIT ?",
  );
  const scoped = [...(threadId ? [threadId] : []), ...(chats ? [JSON.stringify(chats)] : [])];
  const rows = statement.all(...scoped, pattern, pattern, limit) as Array<{
    thread_id: string;
    id: string;
    at: number;
    role: string;
    kind: string;
    text: string | null;
    tool_name: string | null;
    from_name: string | null;
  }>;
  return rows.map((row) => {
    const haystack = row.kind === "activity" ? (row.tool_name ?? "") : (row.text ?? "");
    const hitAt = Math.max(0, haystack.toLowerCase().indexOf(needle));
    const start = Math.max(0, hitAt - 60);
    const end = Math.min(haystack.length, hitAt + needle.length + 90);
    const head = start > 0 ? "…" : "";
    const body = haystack.slice(start, end).replace(/\s+/g, " ").trim();
    const snippet = head + body + (end < haystack.length ? "…" : "");
    const folded = needle.replace(/\s+/g, " ");
    const matchStart = snippet.toLowerCase().indexOf(folded);
    return {
      threadId: row.thread_id,
      messageId: row.id,
      at: row.at,
      role: row.role,
      kind: row.kind,
      snippet,
      matchStart: matchStart < 0 ? head.length : matchStart,
      matchLength: matchStart < 0 ? 0 : folded.length,
      ...(row.from_name ? { from: row.from_name } : {}),
    };
  });
}
