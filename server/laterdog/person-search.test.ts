import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { searchMessagesInDatabase } from "../message-search-query.ts";
import { searchIndex } from "../../deploy/laterdog/home/src/person-index-store.ts";
import { judgeSearch, needlesFrom } from "./person-search-compare.ts";

function nodeSql(database = new DatabaseSync(":memory:")) {
  return {
    all: <T>(query: string, ...params: Array<string | number | null>) => database.prepare(query).all(...params) as T[],
    script: (statements: string) => database.exec(statements),
    batch: (work: () => void) => {
      database.exec("BEGIN");
      try {
        work();
        database.exec("COMMIT");
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
    },
    size: () => 0,
  };
}

interface Row { chat: string; id: string; at: number; role: string; kind: string; text: string; tool?: string }

function both(rows: Row[]) {
  const local = new DatabaseSync(":memory:");
  local.exec("CREATE TABLE messages (thread_id TEXT, id TEXT, at INTEGER, role TEXT, kind TEXT, text TEXT, json TEXT)");
  const insert = local.prepare("INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?)");
  local.exec("BEGIN");
  for (const row of rows) insert.run(row.chat, row.id, row.at, row.role, row.kind, row.kind === "activity" ? null : row.text, JSON.stringify(row.kind === "activity" ? { tool: { name: row.tool } } : {}));
  local.exec("COMMIT");
  const index = searchIndex(nodeSql());
  for (let start = 0; start < rows.length; start += 250) {
    index.feed({ messages: rows.slice(start, start + 250).map((row) => ({ chat: row.chat, id: row.id, dog: "dog-a", at: row.at, role: row.role, kind: row.kind, text: row.kind === "activity" ? row.tool ?? "" : row.text, person: true })) });
  }
  return { local, index };
}

describe("the search box on the person index", () => {
  it("ranks every match by time, also when more messages match than the index looks at one by one", () => {
    const rows: Row[] = Array.from({ length: 2_600 }, (_, n) => ({ chat: `c${n % 7}`, id: `m${n}`, at: 1_000_000 - n * 10, role: "user", kind: "text", text: `note ${n} about the quokka trip` }));
    const { local, index } = both(rows);
    for (const query of ["quokka", "QUOKKA trip", "trip", "note 25"]) {
      for (const limit of [40, 400]) {
        expect(index.search({ query, limit })).toEqual(searchMessagesInDatabase(local, query, limit));
        expect(index.search({ query, limit, chats: ["c3", "c5"] })).toEqual(searchMessagesInDatabase(local, query, limit, undefined, ["c3", "c5"]));
      }
    }
  });

  it("finds a short needle in old messages, not only the newest ones", () => {
    const rows: Row[] = Array.from({ length: 52_000 }, (_, n) => ({ chat: `c${n % 3}`, id: `m${n}`, at: n < 100 ? n : 10_000 + n, role: "bot", kind: "text", text: n < 100 ? `old zq ${n}` : `plain ${n}` }));
    const { local, index } = both(rows);
    expect(index.search({ query: "zq", limit: 40 }).length).toBe(40);
    expect(index.search({ query: "zq", limit: 40 })).toEqual(searchMessagesInDatabase(local, "zq", 40));
  });

  it("folds case the way the home's own search does, tool names included", () => {
    const rows: Row[] = [
      { chat: "a", id: "1", at: 10, role: "user", kind: "text", text: "Été à Lisbonne" },
      { chat: "a", id: "2", at: 20, role: "user", kind: "text", text: "été à Porto" },
      { chat: "b", id: "3", at: 30, role: "bot", kind: "activity", text: "", tool: "Web_Search" },
      { chat: "b", id: "4", at: 40, role: "bot", kind: "digest", text: "web_search digest" },
    ];
    const { local, index } = both(rows);
    for (const query of ["été", "ÉTÉ", "lisbonne", "web_sea", "WEB", "à"]) expect(index.search({ query, limit: 40 })).toEqual(searchMessagesInDatabase(local, query, 40));
  });
});

describe("comparing the two searches", () => {
  const hit = (id: string, at: number) => ({ threadId: "t", messageId: id, at, role: "user", kind: "text", snippet: id, matchStart: 0, matchLength: 1 });
  it("calls equal lists the same, equal times in another order ties, and anything else a difference", () => {
    expect(judgeSearch([hit("a", 3), hit("b", 2)], [hit("a", 3), hit("b", 2)], 40).verdict).toBe("same");
    expect(judgeSearch([hit("a", 3), hit("b", 3)], [hit("b", 3), hit("a", 3)], 40).verdict).toBe("ties");
    expect(judgeSearch([hit("a", 3), hit("b", 2)], [hit("a", 3), hit("c", 2)], 2).verdict).toBe("ties");
    expect(judgeSearch([hit("a", 3), hit("b", 2)], [hit("a", 3), hit("c", 2)], 40).verdict).toBe("differed");
    expect(judgeSearch([hit("a", 3)], [hit("a", 3), hit("b", 2)], 40).verdict).toBe("differed");
  });

  it("takes needles of several lengths from message text and tool names", () => {
    let seed = 1;
    const pick = () => ((seed = (seed * 48_271) % 2_147_483_647) / 2_147_483_647);
    const needles = needlesFrom([{ text: "the dentist moved the appointment to tuesday", tool: null }, { text: null, tool: "web_search" }], pick);
    expect(needles.length).toBeGreaterThan(1);
    for (const needle of needles) expect(needle).toBe(needle.trim());
  });
});
