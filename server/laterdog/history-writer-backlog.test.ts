import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { capabilitySecret, verifyCapabilitySync } from "./signed-capability-node.ts";
import { ensureHistoryOutbox, noteHistoryChat, noteHistoryMessage, outboxSize } from "./history-outbox-db.ts";
import { HistoryWriter } from "./history-writer.ts";
import { chatHistory, serveHistory, type ChatHistoryPort } from "../../deploy/laterdog/home/src/chat-history.ts";

const HOME = "hfeedfacecafe0123456789ab";
const SECRET = "bootstrap-secret-for-tests";
const CALL_MS = 100;

it("keeps up with two hundred busy chats: a backlog across 120 chats reaches the chat objects in about a second, not several", async () => {
  const database = new DatabaseSync(":memory:");
  database.exec(`
    CREATE TABLE messages (thread_id TEXT NOT NULL, id TEXT NOT NULL, at INTEGER NOT NULL, role TEXT NOT NULL, kind TEXT NOT NULL, text TEXT, json TEXT NOT NULL, PRIMARY KEY (thread_id, id));
    CREATE TABLE thread_state (thread_id TEXT PRIMARY KEY, active_leaf_id TEXT);
  `);
  ensureHistoryOutbox(database);
  for (let chat = 0; chat < 120; chat += 1) {
    const threadId = `chat-${String(chat).padStart(3, "0")}`;
    for (let n = 0; n < 3; n += 1) {
      const id = `m-${chat}-${n}`;
      const at = Date.now() + n;
      database.prepare("INSERT INTO messages (thread_id, id, at, role, kind, text, json) VALUES (?, ?, ?, 'user', 'text', ?, ?)").run(threadId, id, at, "hello", JSON.stringify({ id, at, role: "user", kind: "text", text: "hello" }));
      database.prepare("INSERT INTO thread_state (thread_id, active_leaf_id) VALUES (?, ?) ON CONFLICT(thread_id) DO UPDATE SET active_leaf_id = excluded.active_leaf_id").run(threadId, id);
      noteHistoryMessage(database, threadId, id, JSON.stringify({ id, at, role: "user", kind: "text", text: "hello" }), at);
    }
    noteHistoryChat(database, threadId, false);
  }
  const chats = new Map<string, ChatHistoryPort>();
  const chatFor = (home: string, chat: string) => {
    const key = `${home}/${chat}`;
    if (!chats.has(key)) {
      const store = new DatabaseSync(":memory:");
      chats.set(key, chatHistory({ exec: (query, ...bindings) => { const rows = store.prepare(query).all(...(bindings as never[])) as Record<string, unknown>[]; return { toArray: () => rows }; } }));
    }
    return chats.get(key)!;
  };
  const fetcher = (async (_url: string, init: RequestInit) => {
    await new Promise((resolve) => setTimeout(resolve, CALL_MS));
    const token = String((init.headers as Record<string, string>).authorization).slice("Bearer ".length);
    const check = verifyCapabilitySync(capabilitySecret(SECRET), token, { home: HOME, now: Date.now(), kinds: ["turns"] });
    if (!check.ok) return Response.json({ error: check.reason }, { status: 401 });
    return serveHistory(JSON.parse(String(init.body)) as Record<string, unknown>, check.claims, chatFor);
  }) as unknown as typeof fetch;
  const writer = new HistoryWriter({
    origin: "https://home.example", home: HOME, bootstrapSecret: SECRET,
    database: { read: (read) => read(database), write: (write) => write(database) },
    keepOutbox: () => {}, ownerOf: () => "bot-1", knownChats: () => [], filled: () => {}, fetch: fetcher,
  });
  const started = Date.now();
  writer.setMode("shadow");
  while (outboxSize(database) > 0 && Date.now() - started < 10_000) await new Promise((resolve) => setTimeout(resolve, 20));
  const took = Date.now() - started;
  expect(outboxSize(database)).toBe(0);
  expect(took).toBeLessThan(2_000);
}, 15_000);
