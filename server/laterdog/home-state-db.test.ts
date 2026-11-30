import { copyFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { DATA_DIR } from "../config.ts";
import {
  HistoryMirrorRestoring,
  appendMessage,
  chatFollowups,
  closeMessageDb,
  deleteThread,
  homeStateStatus,
  messagesMirrorReady,
  moveHomeStateBack,
  readCommandReceipt,
  answerFromHomeIndex,
  readThread,
  readThreadTail,
  readWholeChatsFromObjects,
  reclaimFreePages,
  watchMessageRows,
  saveChatFollowup,
  threadHasWaitingAsk,
  setActiveLeaf,
  whenMessagesMirrorReady,
  withCommandReceipt,
} from "../message-db.ts";
import { HOME_STATE_FILE, MESSAGES_LATER_ENV, MESSAGES_WINDOW_FILE, STATE_TABLES } from "./home-state-db.ts";
import type { Message } from "../store.ts";
import { ChatIndex } from "./chat-index.ts";
import { IndexReads } from "./chat-index-reads.ts";

const MESSAGES = () => join(DATA_DIR, "messages.db");
const STATE = () => join(DATA_DIR, HOME_STATE_FILE);
const WINDOW = () => join(DATA_DIR, MESSAGES_WINDOW_FILE);
const legacy = (threadId: string) => join(DATA_DIR, `messages-${threadId}.json`);
const said = (id: string, text: string, at: number): Message => ({ id, role: "user", kind: "text", text, at });

function rows(file: string, sql: string): unknown[] {
  const database = new DatabaseSync(file, { readOnly: true });
  try { return database.prepare(sql).all(); } finally { database.close(); }
}

function oldMessagesDb(): void {
  const database = new DatabaseSync(MESSAGES());
  database.exec(`
    CREATE TABLE messages (thread_id TEXT NOT NULL, id TEXT NOT NULL, at INTEGER NOT NULL, role TEXT NOT NULL, kind TEXT NOT NULL, text TEXT, json TEXT NOT NULL, PRIMARY KEY (thread_id, id));
    CREATE TABLE thread_state (thread_id TEXT PRIMARY KEY, active_leaf_id TEXT);
    CREATE TABLE chat_followups (id TEXT PRIMARY KEY, kind TEXT NOT NULL, owner_id TEXT NOT NULL, thread_id TEXT NOT NULL, send_id TEXT, status TEXT NOT NULL, payload TEXT NOT NULL);
    CREATE TABLE command_receipts (kind TEXT NOT NULL, key TEXT NOT NULL, at INTEGER NOT NULL, result TEXT NOT NULL, PRIMARY KEY (kind, key));
  `);
  const insert = database.prepare("INSERT INTO messages VALUES (?, ?, ?, 'user', 'text', ?, ?)");
  for (let i = 1; i <= 3; i += 1) insert.run("old-chat", `m${i}`, i, `before ${i}`, JSON.stringify(said(`m${i}`, `before ${i}`, i)));
  database.prepare("INSERT INTO thread_state VALUES ('old-chat', 'm3')").run();
  database.prepare("INSERT INTO chat_followups VALUES ('f1', 'bot', 'dog', 'old-chat', 'send-1', 'pending', ?)").run(JSON.stringify({ text: "queued before the move" }));
  database.prepare("INSERT INTO command_receipts VALUES ('digest.append', 'k1', 7, 'done')").run();
  database.close();
}

describe("the home's own state lives apart from the chat history", () => {
  beforeEach(() => {
    closeMessageDb();
    delete process.env[MESSAGES_LATER_ENV];
    rmSync(DATA_DIR, { recursive: true, force: true });
    mkdirSync(DATA_DIR, { recursive: true });
  });
  afterEach(() => {
    delete process.env[MESSAGES_LATER_ENV];
  });

  it("moves queued follow-ups and command receipts out of messages.db and keeps every message there", () => {
    oldMessagesDb();
    expect(chatFollowups().map((followup) => [followup.id, followup.payload.text])).toEqual([["f1", "queued before the move"]]);
    expect(readCommandReceipt("digest.append", "k1")).toMatchObject({ result: "done" });
    expect(readThread("old-chat", legacy("old-chat")).messages.map((message) => message.id)).toEqual(["m1", "m2", "m3"]);
    closeMessageDb();
    expect(rows(MESSAGES(), "SELECT COUNT(*) AS n FROM chat_followups")).toEqual([{ n: 0 }]);
    expect(rows(MESSAGES(), "SELECT COUNT(*) AS n FROM command_receipts")).toEqual([{ n: 0 }]);
    expect(rows(MESSAGES(), "SELECT COUNT(*) AS n FROM messages")).toEqual([{ n: 3 }]);
    expect(rows(STATE(), "SELECT id FROM chat_followups")).toEqual([{ id: "f1" }]);
    expect(rows(STATE(), "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('messages', 'thread_state')")).toEqual([]);
  });

  it("writes a message and its command receipt in the state file together, so a replayed command writes nothing twice", () => {
    let applied = 0;
    const run = () => withCommandReceipt("digest.append", "k2", () => { applied += 1; appendMessage("chat", said("a1", "once", 1)); return "ok"; }, 1);
    expect(run()).toEqual({ result: "ok", replayed: false });
    expect(run()).toEqual({ result: "ok", replayed: true });
    expect(applied).toBe(1);
    closeMessageDb();
    expect(rows(MESSAGES(), "SELECT id FROM messages WHERE thread_id = 'chat'")).toEqual([{ id: "a1" }]);
    expect(rows(STATE(), "SELECT key FROM command_receipts")).toEqual([{ key: "k2" }]);
  });

  it("serves while messages.db is still coming back, then puts what was written meanwhile after the history in order", async () => {
    oldMessagesDb();
    readThread("old-chat", legacy("old-chat"));
    closeMessageDb();
    copyFileSync(MESSAGES(), join(DATA_DIR, "messages.saved"));
    rmSync(MESSAGES());
    process.env[MESSAGES_LATER_ENV] = "1";

    expect(messagesMirrorReady()).toBe(false);
    saveChatFollowup({ id: "f2", kind: "bot", ownerId: "dog", threadId: "old-chat", payload: { text: "queued while restoring" } });
    expect(chatFollowups().map((followup) => followup.id)).toEqual(["f1", "f2"]);
    appendMessage("old-chat", said("m4", "during", 4));
    appendMessage("new-chat", said("n1", "brand new", 5));
    appendMessage("gone-chat", said("g1", "deleted later", 6));
    deleteThread("gone-chat");
    expect(() => readThread("old-chat", legacy("old-chat"))).toThrow(HistoryMirrorRestoring);
    expect(existsSync(MESSAGES())).toBe(false);
    expect(existsSync(WINDOW())).toBe(true);
    expect(homeStateStatus()).toMatchObject({ mirror: "window", windowRefused: 1 });

    const ready = whenMessagesMirrorReady();
    copyFileSync(join(DATA_DIR, "messages.saved"), MESSAGES());
    await ready;

    expect(messagesMirrorReady()).toBe(true);
    expect(existsSync(WINDOW())).toBe(false);
    expect(readThread("old-chat", legacy("old-chat")).messages.map((message) => message.id)).toEqual(["m1", "m2", "m3", "m4"]);
    expect(readThread("old-chat", legacy("old-chat")).activeLeafId).toBe("m4");
    expect(readThread("new-chat", legacy("new-chat")).messages.map((message) => message.id)).toEqual(["n1"]);
    expect(readThread("gone-chat", legacy("gone-chat")).messages).toEqual([]);
    expect(chatFollowups().map((followup) => followup.id)).toEqual(["f1", "f2"]);
    expect(homeStateStatus().merged).toMatchObject({ messages: 2, drops: 1 });
  });

  it("reads a whole chat the index cannot answer from its chat object with what was written meanwhile, the same as after messages.db is back", async () => {
    oldMessagesDb();
    readThread("old-chat", legacy("old-chat"));
    closeMessageDb();
    copyFileSync(MESSAGES(), join(DATA_DIR, "messages.saved"));
    rmSync(MESSAGES());
    process.env[MESSAGES_LATER_ENV] = "1";
    const objects: Record<string, { rows: Array<{ id: string; json: string }>; leaf: string | null }> = {
      "old-chat": { rows: [1, 2, 3].map((i) => ({ id: `m${i}`, json: JSON.stringify(said(`m${i}`, `before ${i}`, i)) })), leaf: "m3" },
      "redone-chat": { rows: [{ id: "r0", json: JSON.stringify(said("r0", "before the delete", 1)) }], leaf: "r0" },
    };
    const asked: string[] = [];
    const before = homeStateStatus();
    readWholeChatsFromObjects((threadId) => { asked.push(threadId); return objects[threadId] ?? { rows: [], leaf: null }; });
    try {
      expect(messagesMirrorReady()).toBe(false);
      appendMessage("old-chat", said("m4", "during", 4));
      appendMessage("old-chat", { ...said("m2", "edited during", 2) });
      setActiveLeaf("old-chat", "m4");
      deleteThread("redone-chat");
      appendMessage("redone-chat", said("r1", "after the delete", 7));
      const during = readThread("old-chat", legacy("old-chat"));
      expect(during.messages.map((message) => [message.id, message.text])).toEqual([["m1", "before 1"], ["m2", "edited during"], ["m3", "before 3"], ["m4", "during"]]);
      expect(during.activeLeafId).toBe("m4");
      expect(readThread("redone-chat", legacy("redone-chat")).messages.map((message) => message.id)).toEqual(["r1"]);
      expect(readThread("never-seen", legacy("never-seen")).messages).toEqual([]);
      expect(asked).toEqual(["old-chat", "redone-chat", "never-seen"]);
      expect(homeStateStatus()).toMatchObject({ mirror: "window", windowRefused: before.windowRefused, windowFetched: before.windowFetched + 3 });

      const ready = whenMessagesMirrorReady();
      copyFileSync(join(DATA_DIR, "messages.saved"), MESSAGES());
      await ready;
      const after = readThread("old-chat", legacy("old-chat"));
      expect(after.messages).toEqual(during.messages);
      expect(after.activeLeafId).toBe(during.activeLeafId);
    } finally {
      readWholeChatsFromObjects(null);
    }
  });

  it("reads a chat the home index holds in full, empty ones too, while messages.db is still coming back", async () => {
    const index = new ChatIndex(":memory:");
    const reads = new IndexReads({ index, knownChats: () => ["empty", "short"] });
    reads.setMode("on");
    watchMessageRows({ put: (threadId, message, json) => index.note(threadId, message, json), leaf: (threadId, leaf) => index.setLeaf(threadId, leaf), drop: (threadId) => index.forget(threadId) });
    answerFromHomeIndex(reads);
    try {
      process.env[MESSAGES_LATER_ENV] = "1";
      index.markFed("empty");
      index.markFed("short");
      appendMessage("short", said("s1", "one", 1));
      expect(readThread("empty", legacy("empty"))).toEqual({ messages: [], activeLeafId: null, hasMore: false });
      expect(readThread("short", legacy("short")).messages.map((message) => message.id)).toEqual(["s1"]);
      expect(readThreadTail("empty", legacy("empty"), 0).messages).toEqual([]);
      expect(() => readThread("unknown", legacy("unknown"))).toThrow(HistoryMirrorRestoring);
      expect(readThreadTail("unknown", legacy("unknown"), 0)).toEqual({ messages: [], activeLeafId: null, hasMore: true });
      expect(readThreadTail("unknown", legacy("unknown"), 60)).toEqual({ messages: [], activeLeafId: null, hasMore: true });
      expect(readThreadTail("short", legacy("short"), 60).messages.map((message) => message.id)).toEqual(["s1"]);
      expect(threadHasWaitingAsk("unknown")).toBe(false);
    } finally {
      answerFromHomeIndex(null);
      watchMessageRows(null);
    }
  });

  it("finishes the merge after a crash that left the window file behind", () => {
    process.env[MESSAGES_LATER_ENV] = "1";
    appendMessage("chat", said("w1", "written before the crash", 1));
    setActiveLeaf("chat", "w1");
    closeMessageDb();
    delete process.env[MESSAGES_LATER_ENV];
    oldMessagesDb();
    expect(readThread("chat", legacy("chat")).messages.map((message) => message.id)).toEqual(["w1"]);
    expect(readThread("old-chat", legacy("old-chat")).messages).toHaveLength(3);
    expect(existsSync(WINDOW())).toBe(false);
  });

  it("puts the state back into messages.db for an older server and removes the state file", () => {
    oldMessagesDb();
    saveChatFollowup({ id: "f3", kind: "bot", ownerId: "dog", threadId: "old-chat", payload: { text: "queued after the move" } });
    expect(moveHomeStateBack().rows).toBeGreaterThanOrEqual(3);
    closeMessageDb();
    expect(existsSync(STATE())).toBe(false);
    expect(rows(MESSAGES(), "SELECT id FROM chat_followups ORDER BY rowid")).toEqual([{ id: "f1" }, { id: "f3" }]);
    expect(rows(MESSAGES(), "SELECT key FROM command_receipts")).toEqual([{ key: "k1" }]);
  });

  it("keeps every state table out of messages.db once the home has opened", () => {
    readThread("any", legacy("any"));
    closeMessageDb();
    const inMessages = rows(MESSAGES(), "SELECT name FROM sqlite_master WHERE type = 'table'").map((row) => (row as { name: string }).name);
    const inState = rows(STATE(), "SELECT name FROM sqlite_master WHERE type = 'table'").map((row) => (row as { name: string }).name);
    for (const table of STATE_TABLES) {
      expect(inState).toContain(table);
      expect(inMessages).not.toContain(table);
    }
    expect(inMessages).toEqual(expect.arrayContaining(["messages", "thread_state", "memory_files"]));
  });
});

describe("giving freed space in messages.db back to the disk", () => {
  beforeEach(() => {
    closeMessageDb();
    delete process.env[MESSAGES_LATER_ENV];
    rmSync(DATA_DIR, { recursive: true, force: true });
    mkdirSync(DATA_DIR, { recursive: true });
  });

  it("leaves freed pages for SQLite to reuse while the disk has room, and compacts the file only when the disk runs short", () => {
    const big = "x".repeat(4_000);
    for (let i = 0; i < 400; i += 1) appendMessage("gone", said(`g${i}`, big, i));
    deleteThread("gone");
    expect(reclaimFreePages(10 * 1024 ** 3, 1024 * 1024)).toBe(0);
    expect(reclaimFreePages(2 * 1024 ** 3, 1024 * 1024)).toBeGreaterThan(1024 * 1024);
    expect(reclaimFreePages(2 * 1024 ** 3, 1024 * 1024)).toBe(0);
  });
});
