import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { capabilitySecret, verifyCapabilitySync } from "./signed-capability-node.ts";
import { ensureHistoryOutbox, isCovered, markCovered, noteHistoryChat, noteHistoryMessage, outboxSize } from "./history-outbox-db.ts";
import { HistoryWriter, type HistoryDatabase } from "./history-writer.ts";
import { chatHistory, serveHistory, type ChatHistoryPort } from "../../deploy/laterdog/home/src/chat-history.ts";

const HOME = "hfeedfacecafe0123456789ab";
const SECRET = "bootstrap-secret-for-tests";

function localDatabase(): DatabaseSync {
  const database = new DatabaseSync(":memory:");
  database.exec(`
    CREATE TABLE messages (thread_id TEXT NOT NULL, id TEXT NOT NULL, at INTEGER NOT NULL, role TEXT NOT NULL, kind TEXT NOT NULL, text TEXT, json TEXT NOT NULL, PRIMARY KEY (thread_id, id));
    CREATE TABLE thread_state (thread_id TEXT PRIMARY KEY, active_leaf_id TEXT);
  `);
  ensureHistoryOutbox(database);
  return database;
}

function port(database: DatabaseSync): HistoryDatabase {
  return {
    read: (read) => read(database),
    write: (write) => {
      database.exec("BEGIN");
      try {
        const result = write(database);
        database.exec("COMMIT");
        return result;
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
    },
  };
}

function objects() {
  const chats = new Map<string, ChatHistoryPort>();
  let down = false;
  const calls: string[] = [];
  const chatFor = (home: string, chat: string) => {
    const key = `${home}/${chat}`;
    if (!chats.has(key)) {
      const database = new DatabaseSync(":memory:");
      chats.set(key, chatHistory({ exec: (query, ...bindings) => { const rows = database.prepare(query).all(...(bindings as never[])) as Record<string, unknown>[]; return { toArray: () => rows }; } }));
    }
    return chats.get(key)!;
  };
  const fetcher = (async (_url: string, init: RequestInit) => {
    if (down) throw new Error("connection refused");
    const token = String((init.headers as Record<string, string>).authorization).slice("Bearer ".length);
    const check = verifyCapabilitySync(capabilitySecret(SECRET), token, { home: HOME, now: Date.now(), kinds: ["turns"] });
    if (!check.ok) return Response.json({ error: check.reason }, { status: 401 });
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    calls.push(`${check.claims.chat}:${String(body.op)}`);
    return serveHistory(body, check.claims, chatFor);
  }) as unknown as typeof fetch;
  return { chatFor, fetcher, calls, setDown: (value: boolean) => { down = value; } };
}

function write(database: DatabaseSync, threadId: string, id: string, text: string, at = Date.now()) {
  const json = JSON.stringify({ id, at, role: "user", kind: "text", text });
  database.prepare("INSERT INTO messages (thread_id, id, at, role, kind, text, json) VALUES (?, ?, ?, 'user', 'text', ?, ?) ON CONFLICT(thread_id, id) DO UPDATE SET json = excluded.json, text = excluded.text")
    .run(threadId, id, at, text, json);
  database.prepare("INSERT INTO thread_state (thread_id, active_leaf_id) VALUES (?, ?) ON CONFLICT(thread_id) DO UPDATE SET active_leaf_id = excluded.active_leaf_id").run(threadId, id);
  noteHistoryMessage(database, threadId, id, json, at);
  noteHistoryChat(database, threadId, false);
}

function writer(database: DatabaseSync, remote: ReturnType<typeof objects>, known: string[] = [], inScope?: (threadId: string) => boolean) {
  let outbox = false;
  const filled: string[] = [];
  const instance = new HistoryWriter({
    origin: "https://home.example", home: HOME, bootstrapSecret: SECRET, database: port(database),
    keepOutbox: (on) => { outbox = on; }, ownerOf: () => "bot-1", knownChats: () => known, filled: (id) => filled.push(id), fetch: remote.fetcher, inScope,
  });
  return { instance, outbox: () => outbox, filled };
}

describe("history writer", () => {
  it("sends local writes to the chat object in order, with the active leaf, and empties the outbox", async () => {
    const database = localDatabase();
    const remote = objects();
    const { instance } = writer(database, remote);
    for (let i = 1; i <= 5; i += 1) write(database, "chat-a", `m${i}`, `hello ${i}`, 1000 + i);
    write(database, "chat-a", "m2", "edited");
    instance.setMode("shadow");
    await instance.idle();
    expect(database.prepare("SELECT COUNT(*) AS n FROM history_outbox").get()).toEqual({ n: 0 });
    const page = await remote.chatFor(HOME, "chat-a").pageBefore(null, 10);
    expect(page.rows.map((row) => row.id)).toEqual(["m1", "m2", "m3", "m4", "m5"]);
    expect(JSON.parse(page.rows[1]!.json).text).toBe("edited");
    expect(page.leaf).toBe("m2");
  });

  it("keeps writes in the outbox while the object is unreachable and sends them once it answers", async () => {
    const database = localDatabase();
    const remote = objects();
    const { instance } = writer(database, remote);
    instance.setMode("shadow");
    await instance.idle();
    remote.setDown(true);
    write(database, "chat-b", "m1", "one");
    await instance.idle();
    expect(port(database).read(outboxSize)).toBeGreaterThan(0);
    expect(instance.state().failures).toBeGreaterThan(0);
    remote.setDown(false);
    await instance.idle();
    await instance.idle();
    expect((await remote.chatFor(HOME, "chat-b").stats()).count).toBe(1);
  });

  it("clears a deleted chat in the object", async () => {
    const database = localDatabase();
    const remote = objects();
    const { instance } = writer(database, remote);
    write(database, "chat-c", "m1", "one");
    instance.setMode("shadow");
    await instance.idle();
    database.prepare("DELETE FROM messages WHERE thread_id = 'chat-c'").run();
    noteHistoryChat(database, "chat-c", true);
    await instance.idle();
    expect((await remote.chatFor(HOME, "chat-c").stats()).count).toBe(0);
  });

  it("copies a chat that existed before the switch and checks the counts", async () => {
    const database = localDatabase();
    const remote = objects();
    for (let i = 1; i <= 450; i += 1) {
      database.prepare("INSERT INTO messages (thread_id, id, at, role, kind, text, json) VALUES ('old', ?, ?, 'bot', 'text', 'x', ?)").run(`m${i}`, i, JSON.stringify({ id: `m${i}`, n: i }));
    }
    await remote.chatFor(HOME, "old").append([{ id: "stray", at: 1, json: "{}" }]);
    const { instance } = writer(database, remote);
    instance.setMode("shadow");
    await instance.reconcileAll("copy");
    const stats = await remote.chatFor(HOME, "old").stats();
    expect(stats.count).toBe(450);
    expect(instance.state().covered).toBe(1);
    expect(instance.state().mismatched).toEqual([]);
  });

  it("puts a chat object back in the chat's order when its rows landed out of order with the same count and size", async () => {
    const database = localDatabase();
    const remote = objects();
    for (let i = 1; i <= 3; i += 1) write(database, "chat-o", `m${i}`, `t${i}`, 100 + i);
    database.prepare("DELETE FROM history_outbox").run();
    const json = (id: string) => (database.prepare("SELECT json FROM messages WHERE id = ?").get(id) as { json: string }).json;
    await remote.chatFor(HOME, "chat-o").write([{ op: "put", id: "m3", at: 103, json: json("m3") }]);
    await remote.chatFor(HOME, "chat-o").write([{ op: "put", id: "m1", at: 101, json: json("m1") }, { op: "put", id: "m2", at: 102, json: json("m2") }]);
    const { instance } = writer(database, remote, ["chat-o"]);
    instance.setMode("object-writer");
    await instance.idle();
    const page = await remote.chatFor(HOME, "chat-o").pageBefore(null, 10);
    expect(page.rows.map((row) => row.id)).toEqual(["m1", "m2", "m3"]);
    expect(instance.state().covered).toBe(1);
    expect(instance.state().mismatched).toEqual([]);
  });

  it("copies a chat again when the object holds a different message of the same count and size", async () => {
    const database = localDatabase();
    const remote = objects();
    write(database, "chat-p", "m1", "one", 5);
    database.prepare("DELETE FROM history_outbox").run();
    const json = (database.prepare("SELECT json FROM messages WHERE id = 'm1'").get() as { json: string }).json;
    await remote.chatFor(HOME, "chat-p").write([{ op: "put", id: "x1", at: 5, json: json.replace('"m1"', '"x1"') }]);
    const { instance } = writer(database, remote, ["chat-p"]);
    instance.setMode("shadow");
    await instance.idle();
    const page = await remote.chatFor(HOME, "chat-p").pageBefore(null, 10);
    expect(page.rows.map((row) => row.id)).toEqual(["m1"]);
  });

  it("refills a chat from its object after the local copy is lost, before the turn reads it", async () => {
    const remote = objects();
    const first = localDatabase();
    const before = writer(first, remote);
    for (let i = 1; i <= 3; i += 1) write(first, "chat-d", `m${i}`, `t${i}`, 100 + i);
    before.instance.setMode("object-writer");
    await before.instance.idle();
    await before.instance.reconcileAll("record");

    const fresh = localDatabase();
    write(fresh, "chat-d", "m4", "arrived before the refill", 200);
    const after = writer(fresh, remote, ["chat-d"]);
    after.instance.setMode("object-writer");
    await after.instance.ensureChat("chat-d");
    await after.instance.idle();
    const ids = (fresh.prepare("SELECT id FROM messages WHERE thread_id = 'chat-d' ORDER BY rowid").all() as Array<{ id: string }>).map((row) => row.id);
    expect(ids).toEqual(["m1", "m2", "m3", "m4"]);
    expect(after.filled).toContain("chat-d");
    expect((await remote.chatFor(HOME, "chat-d").stats()).count).toBe(4);
  });

  it("prefers the object's copy of a message the local save holds an older version of", async () => {
    const remote = objects();
    const database = localDatabase();
    const { instance } = writer(database, remote, ["chat-e"]);
    write(database, "chat-e", "m1", "old");
    instance.setMode("object-writer");
    await instance.idle();
    await remote.chatFor(HOME, "chat-e").write([{ op: "put", id: "m1", at: 5, json: JSON.stringify({ id: "m1", role: "user", kind: "text", text: "newer" }) }]);
    database.prepare("DELETE FROM history_coverage").run();
    await instance.ensureChat("chat-e");
    expect((database.prepare("SELECT text FROM messages WHERE id = 'm1'").get() as { text: string }).text).toBe("newer");
  });

  it("brings every chat back from the objects on the way off", async () => {
    const remote = objects();
    const first = localDatabase();
    const on = writer(first, remote);
    write(first, "chat-f", "m1", "kept");
    on.instance.setMode("object-writer");
    await on.instance.idle();
    const fresh = localDatabase();
    const off = writer(fresh, remote, ["chat-f"]);
    off.instance.setMode("object-writer");
    await off.instance.idle();
    off.instance.setMode("off");
    await off.instance.idle();
    expect(fresh.prepare("SELECT COUNT(*) AS n FROM messages WHERE thread_id = 'chat-f'").get()).toEqual({ n: 1 });
    expect(off.outbox()).toBe(false);
  });

  it("leaves chats of dogs outside the scope alone until the scope widens", async () => {
    const database = localDatabase();
    const remote = objects();
    const scope = new Set(["chat-in"]);
    const { instance } = writer(database, remote, [], (threadId) => scope.has(threadId));
    write(database, "chat-in", "m1", "in");
    write(database, "chat-out", "m1", "out");
    instance.setMode("shadow");
    await instance.idle();
    expect((await remote.chatFor(HOME, "chat-in").stats()).count).toBe(1);
    expect((await remote.chatFor(HOME, "chat-out").stats()).count).toBe(0);
    expect(port(database).read(outboxSize)).toBe(0);
    scope.add("chat-out");
    instance.rescope();
    await instance.idle();
    expect((await remote.chatFor(HOME, "chat-out").stats()).count).toBe(1);
  });

  it("checks every chat again after a spell switched off, so writes made while off reach the object", async () => {
    const database = localDatabase();
    const remote = objects();
    const { instance } = writer(database, remote);
    write(database, "chat-g", "m1", "one");
    instance.setMode("shadow");
    await instance.idle();
    instance.setMode("off");
    await instance.idle();
    database.prepare("INSERT INTO messages (thread_id, id, at, role, kind, text, json) VALUES ('chat-g', 'm2', 2, 'user', 'text', 'two', '{}')").run();
    instance.setMode("shadow");
    await instance.idle();
    expect((await remote.chatFor(HOME, "chat-g").stats()).count).toBe(2);
  });
});

describe("history writer after a crash", () => {
  function restoredFrom(database: DatabaseSync): DatabaseSync {
    const folder = mkdtempSync(join(tmpdir(), "history-restore-"));
    try {
      database.exec(`VACUUM INTO '${join(folder, "saved.db")}'`);
      const saved = new DatabaseSync(join(folder, "saved.db"));
      const copy = new DatabaseSync(":memory:");
      copy.exec(`ATTACH DATABASE '${join(folder, "saved.db")}' AS saved`);
      for (const { name, sql } of saved.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string; sql: string }>) {
        copy.exec(sql);
        copy.exec(`INSERT INTO main.${name} SELECT * FROM saved.${name}`);
      }
      copy.exec("DETACH DATABASE saved");
      saved.close();
      return copy;
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }
  const ids = (database: DatabaseSync, threadId: string) =>
    (database.prepare("SELECT id FROM messages WHERE thread_id = ? ORDER BY rowid").all(threadId) as Array<{ id: string }>).map((row) => row.id);

  it("brings back, in order, what the chat object took after the last save, when the home restarts from that save", async () => {
    const remote = objects();
    const live = localDatabase();
    const first = writer(live, remote, ["chat-r"]);
    write(live, "chat-r", "m1", "one", 101);
    write(live, "chat-r", "m2", "two, still being written", 102);
    first.instance.setMode("object-writer");
    await first.instance.idle();
    await first.instance.reconcileAll("record");
    const saved = restoredFrom(live);
    write(live, "chat-r", "m2", "two, finished", 102);
    write(live, "chat-r", "m3", "three", 103);
    write(live, "chat-r", "m4", "four", 104);
    await first.instance.idle();

    const after = writer(saved, remote, ["chat-r"]);
    after.instance.setMode("object-writer");
    await after.instance.verify();
    expect(ids(saved, "chat-r")).toEqual(["m1", "m2", "m3", "m4"]);
    expect((saved.prepare("SELECT text FROM messages WHERE id = 'm2'").get() as { text: string }).text).toBe("two, finished");
    expect((saved.prepare("SELECT active_leaf_id FROM thread_state WHERE thread_id = 'chat-r'").get() as { active_leaf_id: string }).active_leaf_id).toBe("m4");
    expect((await remote.chatFor(HOME, "chat-r").pageBefore(null, 10)).rows.map((row) => row.id)).toEqual(["m1", "m2", "m3", "m4"]);
    expect(after.instance.state().verify).toMatchObject({ checked: 1, repaired: 1, failures: 0 });
  });

  it("sends a write the restored messages.db never got from the outbox's own copy instead of deleting it from the chat object", async () => {
    const remote = objects();
    const live = localDatabase();
    const first = writer(live, remote, ["chat-o"]);
    first.instance.setMode("object-writer");
    write(live, "chat-o", "m1", "one", 101);
    await first.instance.idle();
    remote.setDown(true);
    write(live, "chat-o", "m2", "two, written after messages.db was saved", 102);
    const outboxOnly = restoredFrom(live);
    outboxOnly.prepare("DELETE FROM messages WHERE id = 'm2'").run();
    remote.setDown(false);
    const after = writer(outboxOnly, remote, ["chat-o"]);
    after.instance.setMode("object-writer");
    await after.instance.idle();
    expect((await remote.chatFor(HOME, "chat-o").pageBefore(null, 10)).rows.map((row) => [row.id, JSON.parse(row.json).text])).toEqual([["m1", "one"], ["m2", "two, written after messages.db was saved"]]);
    await after.instance.verify();
    expect(ids(outboxOnly, "chat-o")).toEqual(["m1", "m2"]);
  });

  it("never writes the home's older copy over the chat object, and sends back what the object never got", async () => {
    const remote = objects();
    const live = localDatabase();
    const first = writer(live, remote, ["chat-s"]);
    for (let i = 1; i <= 3; i += 1) write(live, "chat-s", `m${i}`, `t${i}`, 100 + i);
    first.instance.setMode("object-writer");
    await first.instance.idle();
    await first.instance.reconcileAll("record");
    const saved = restoredFrom(live);
    await remote.chatFor(HOME, "chat-s").write([{ op: "put", id: "m2", at: 102, json: JSON.stringify({ id: "m2", at: 102, role: "user", kind: "text", text: "t2, edited after the save" }) }]);
    saved.prepare("INSERT INTO messages (thread_id, id, at, role, kind, text, json) VALUES ('chat-s', 'm4', 104, 'bot', 'text', 'written at boot without an outbox entry', ?)").run(JSON.stringify({ id: "m4", at: 104, role: "bot", kind: "text", text: "written at boot without an outbox entry" }));

    const after = writer(saved, remote, ["chat-s"]);
    after.instance.setMode("object-writer");
    await after.instance.verify();
    expect((await remote.chatFor(HOME, "chat-s").pageBefore(null, 10)).rows.map((row) => row.id)).toEqual(["m1", "m2", "m3", "m4"]);
    expect(ids(saved, "chat-s")).toEqual(["m1", "m2", "m3", "m4"]);
    expect((saved.prepare("SELECT text FROM messages WHERE id = 'm2'").get() as { text: string }).text).toBe("t2, edited after the save");
    expect(after.instance.state()).toMatchObject({ requeued: 1, mismatched: [] });
  });

  it("keeps a write the object has not taken yet in its place while bringing the rest back", async () => {
    const remote = objects();
    const live = localDatabase();
    const first = writer(live, remote, ["chat-t"]);
    write(live, "chat-t", "m1", "one", 101);
    first.instance.setMode("object-writer");
    await first.instance.idle();
    await first.instance.reconcileAll("record");
    const saved = restoredFrom(live);
    write(live, "chat-t", "m2", "two", 102);
    await first.instance.idle();
    write(saved, "chat-t", "m9", "written after the restart, not sent yet", 109);

    const after = writer(saved, remote, ["chat-t"]);
    await after.instance.reconcile("chat-t", "record");
    expect(ids(saved, "chat-t")).toEqual(["m1", "m2", "m9"]);
    after.instance.setMode("object-writer");
    await after.instance.idle();
    expect((await remote.chatFor(HOME, "chat-t").pageBefore(null, 10)).rows.map((row) => row.id)).toEqual(["m1", "m2", "m9"]);
  });

  it("counts a chat as matching its object while the turn is still writing to it", async () => {
    const remote = objects();
    const live = localDatabase();
    const { instance } = writer(live, remote, ["chat-v"]);
    write(live, "chat-v", "m1", "one", 101);
    instance.setMode("object-writer");
    await instance.idle();
    await instance.reconcileAll("record");
    write(live, "chat-v", "m1", "one, still streaming", 101);
    write(live, "chat-v", "m2", "two, not sent yet", 102);
    expect(await instance.reconcile("chat-v", "record")).toBe(true);
    expect(instance.state().mismatched).toEqual([]);
  });

  it("sends a new write to the chat object within a few tens of milliseconds once the object is the record", async () => {
    const remote = objects();
    const database = localDatabase();
    const { instance } = writer(database, remote, []);
    instance.setMode("object-writer");
    await instance.idle();
    const started = Date.now();
    write(database, "chat-u", "m1", "quick", 1);
    instance.wake();
    for (let i = 0; i < 100 && (await remote.chatFor(HOME, "chat-u").stats()).count === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
    expect((await remote.chatFor(HOME, "chat-u").stats()).count).toBe(1);
    expect(Date.now() - started).toBeLessThan(200);
  });
});

describe("history coverage", () => {
  it("answers whether one chat is covered without listing every covered chat", () => {
    const database = localDatabase();
    for (let i = 0; i < 50; i++) markCovered(database, `chat-${i}`, { count: i, bytes: i * 10 }, i);
    const statements: string[] = [];
    const prepare = database.prepare.bind(database);
    database.prepare = ((sql: string) => { statements.push(sql); return prepare(sql); }) as typeof database.prepare;
    expect(isCovered(database, "chat-7")).toBe(true);
    expect(isCovered(database, "chat-70")).toBe(false);
    expect(statements.every((sql) => sql.includes("WHERE thread_id = ?"))).toBe(true);
  });
});
