import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { openMessagesFile } from "../message-db.ts";
import { MessagesRebuildStopped, rebuildMessages, rebuildOffThreadUntilDone, rebuildUntilDone, rebuiltMemoryFiles, rebuildingFile, type ObjectPage } from "./messages-rebuild.ts";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

const made: string[] = [];
afterEach(() => { for (const path of made.splice(0)) rmSync(path, { recursive: true, force: true }); });

function objects(chats: Record<string, { rows: Array<{ id: string; at: number; json: string }>; leaf: string | null }>) {
  return async (threadId: string, after: number, limit: number): Promise<ObjectPage> => {
    const chat = chats[threadId] ?? { rows: [], leaf: null };
    const rows = chat.rows.map((row, index) => ({ ...row, ord: index + 1 })).filter((row) => row.ord > after);
    return { rows: rows.slice(0, limit), more: rows.length > limit, leaf: chat.leaf };
  };
}

const message = (id: string, at: number, extra: Record<string, unknown> = {}) => ({ id, at, json: JSON.stringify({ id, at, role: "user", kind: "text", text: `hello ${id}`, ...extra }) });

describe("bringing messages.db back from the chat objects", () => {
  it("writes every chat's messages in object order with its branch end, and the memory index, then puts the file in place", async () => {
    const dir = mkdtempSync(join(tmpdir(), "laterdog-rebuild-"));
    made.push(dir);
    const file = join(dir, "messages.db");
    const long = Array.from({ length: 1_203 }, (_, n) => message(`l${n}`, 5_000 - n));
    const result = await rebuildMessages({
      file,
      open: openMessagesFile,
      chats: () => ["a", "long", "a", "empty"],
      page: objects({ a: { rows: [message("a1", 10), message("a2", 5, { role: "bot", kind: "activity", text: undefined })], leaf: "a2" }, long: { rows: long, leaf: "l1202" } }),
      memory: async () => [{ dog: "dog-a", path: "MEMORY.md", text: "remember the quokka", mtimeMs: 7, bytes: 19 }],
    });
    expect(result).toMatchObject({ chats: 3, messages: 1_205, memoryFiles: 1, placed: true });
    expect(existsSync(rebuildingFile(file))).toBe(false);
    const database = new DatabaseSync(file, { readOnly: true });
    expect(database.prepare("SELECT id, role, kind, text FROM messages WHERE thread_id = 'a' ORDER BY rowid").all()).toEqual([
      { id: "a1", role: "user", kind: "text", text: "hello a1" },
      { id: "a2", role: "bot", kind: "activity", text: null },
    ]);
    expect((database.prepare("SELECT id FROM messages WHERE thread_id = 'long' ORDER BY rowid").all() as Array<{ id: string }>).map((row) => row.id)).toEqual(long.map((row) => row.id));
    expect(database.prepare("SELECT thread_id, active_leaf_id FROM thread_state ORDER BY thread_id").all()).toEqual([
      { thread_id: "a", active_leaf_id: "a2" },
      { thread_id: "long", active_leaf_id: "l1202" },
    ]);
    expect(database.prepare("SELECT count(*) AS n FROM messages_fts WHERE messages_fts MATCH 'a1'").get()).toEqual({ n: 1 });
    expect(database.prepare("SELECT bot_id, path, bytes FROM memory_files").all()).toEqual([{ bot_id: "dog-a", path: "MEMORY.md", bytes: 19 }]);
    database.close();
  });

  it("stops, leaving nothing behind, when messages.db comes back another way, and tries again after a failed read", async () => {
    const dir = mkdtempSync(join(tmpdir(), "laterdog-rebuild-"));
    made.push(dir);
    const file = join(dir, "messages.db");
    const page = async (): Promise<ObjectPage> => {
      writeFileSync(file, "");
      return { rows: [{ ...message("x", 1), ord: 1 }], more: false, leaf: "x" };
    };
    await expect(rebuildMessages({ file, open: openMessagesFile, chats: () => ["c"], page })).rejects.toBeInstanceOf(MessagesRebuildStopped);
    expect(existsSync(rebuildingFile(file))).toBe(false);
    rmSync(file);
    let calls = 0;
    const waits: number[] = [];
    const flaky = async (): Promise<ObjectPage> => {
      calls += 1;
      if (calls === 1) throw new Error("history after answered 503");
      return { rows: [{ ...message("y", 2), ord: 1 }], more: false, leaf: "y" };
    };
    const done = await rebuildUntilDone({ file, open: openMessagesFile, chats: () => ["c"], page: flaky }, async (ms) => { waits.push(ms); });
    expect(done).toMatchObject({ messages: 1, placed: true });
    expect(waits).toEqual([5_000]);
  });

  it("takes each dog's memory files from the index only while the file on disk is the one the index holds", async () => {
    const files = await rebuiltMemoryFiles(
      ["dog-a", "dog-b"],
      async (dog) => dog === "dog-a" ? [{ path: "MEMORY.md", text: "kept", mtime: 100 }, { path: "memory/old.md", text: "changed since", mtime: 50 }] : null,
      async (_dog, path) => path === "MEMORY.md" ? { mtimeMs: 100.7, size: 4 } : { mtimeMs: 60, size: 9 },
    );
    expect(files).toEqual([{ dog: "dog-a", path: "MEMORY.md", text: "kept", mtimeMs: 100, bytes: 4 }]);
  });

  it("builds messages.db in a worker thread from the chat objects, asking for each chat with that chat's own pass", async () => {
    const dir = mkdtempSync(join(tmpdir(), "laterdog-rebuild-"));
    made.push(dir);
    const file = join(dir, "messages.db");
    const chats: Record<string, Array<{ id: string; at: number; json: string }>> = { c1: [message("x1", 1), message("x2", 2)], c2: [message("y1", 3)] };
    const asked: string[] = [];
    const server = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => { body += chunk; });
      request.on("end", () => {
        const token = String(request.headers.authorization ?? "");
        const chat = (JSON.parse(Buffer.from(token.replace("Bearer ", "").split(".")[1] ?? "", "base64url").toString() || "{}") as { c?: string }).c ?? "";
        asked.push(chat);
        const { after } = JSON.parse(body) as { after: number };
        const rows = (chats[chat] ?? []).map((row, index) => ({ ...row, ord: index + 1 })).filter((row) => row.ord > after);
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ rows, more: false, leaf: rows.at(-1)?.id ?? null }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const lines: string[] = [];
    const result = await rebuildOffThreadUntilDone({
      file,
      origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      home: "h-test-home",
      bootstrapSecret: "s".repeat(48),
      chats: () => [{ chat: "c1", dog: "dog-a" }, { chat: "c2", dog: "dog-b" }],
      memory: async () => [{ dog: "dog-a", path: "MEMORY.md", text: "hi", mtimeMs: 1, bytes: 2 }],
    }, (line) => lines.push(line));
    server.close();
    expect(result).toMatchObject({ chats: 2, messages: 3, memoryFiles: 1, placed: true });
    expect(lines.at(-1)).toContain("off the main thread");
    const database = new DatabaseSync(file, { readOnly: true });
    expect((database.prepare("SELECT thread_id, id FROM messages ORDER BY rowid").all() as Array<{ id: string }>).map((row) => row.id).sort()).toEqual(["x1", "x2", "y1"]);
    database.close();
  });
});
