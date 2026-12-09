import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { DATA_DIR } from "../config.ts";
import {
  answerFromHomeIndex,
  appendMessage,
  closeMessageDb,
  deleteThread,
  hasPendingRequest,
  insertMessage,
  latestMessageAts,
  latestPersonMessageAts,
  latestSaidByBot,
  openPermissionCards,
  openRequestCards,
  questionCardsCountingDown,
  readThread,
  readShownTail,
  readThreadTail,
  threadHasWaitingAsk,
  threadsReferencing,
  updateMessage,
  watchMessageRows,
} from "../message-db.ts";
import { Store, type Message } from "../store.ts";
import { ChatIndex } from "./chat-index.ts";
import { shownPageReached, shownPageStart } from "../message-pages.ts";
import { ChatIndexFeeder, IndexReads } from "./chat-index-reads.ts";

const msg = (id: string, at: number, extra: Partial<Message> = {}): Message => ({ id, role: "user", kind: "text", text: `text ${id}`, at, ...extra } as Message);

function homeIndex(chats: string[]) {
  const index = new ChatIndex(":memory:");
  const reads = new IndexReads({ index, knownChats: () => chats });
  watchMessageRows({ put: (threadId, message, json) => index.note(threadId, message, json), leaf: (threadId, leaf) => index.setLeaf(threadId, leaf), drop: (threadId) => { index.forget(threadId); reads.fedChanged(); } });
  answerFromHomeIndex(reads);
  for (const chat of chats) index.markFed(chat);
  reads.fedChanged();
  return { index, reads };
}

function writeChats() {
  insertMessage("a", msg("a1", 100));
  insertMessage("a", msg("a2", 300, { role: "bot", text: "the bot said this", attachments: [{ kind: "image", path: "/api/attachments/pic-1.png", mime: "image/png" }] } as Partial<Message>));
  insertMessage("a", msg("a3", 250, { peerAsk: { botId: "x", name: "X" } } as Partial<Message>));
  insertMessage("a", msg("a4", 260, { role: "bot", kind: "options", text: null, card: { requestType: "permission", tool: "mac_run", requestId: "r1" } } as unknown as Partial<Message>));
  insertMessage("b", msg("b1", 50, { needsYou: { status: "waiting" } } as Partial<Message>));
  insertMessage("b", msg("b2", 60, { requestPending: true } as Partial<Message>));
  insertMessage("b", msg("b3", 70, { role: "bot", kind: "options", text: null, card: { autoAnswerAt: 999, answered: "yes" } } as unknown as Partial<Message>));
  insertMessage("b", msg("b4", 80, { role: "bot", text: "see /api/attachments/doc-9.pdf here", from: { botId: "dog-2" } } as unknown as Partial<Message>));
}

function answers() {
  return {
    latest: [...latestMessageAts(["a", "b", "c"])].sort(),
    person: [...latestPersonMessageAts(["a", "b", "c"])].sort(),
    permission: openPermissionCards().map((row) => row.message.id).sort(),
    requests: openRequestCards(["mac_run"]).map((row) => row.message.id).sort(),
    countdown: questionCardsCountingDown().map((row) => row.message.id).sort(),
    waiting: [threadHasWaitingAsk("a"), threadHasWaitingAsk("b"), threadHasWaitingAsk("c")],
    pending: [hasPendingRequest("a", "/nope-a"), hasPendingRequest("b", "/nope-b")],
    refs: [threadsReferencing("pic-1.png"), threadsReferencing("doc-9.pdf"), threadsReferencing("nothing")],
    said: latestSaidByBot(["a", "b"], "dog-2", 0, 5),
    saidOther: latestSaidByBot(["a", "b"], "dog-3", 0, 5),
  };
}

describe("the home's small chat index", () => {
  beforeEach(() => {
    closeMessageDb();
    rmSync(join(DATA_DIR, "messages.db"), { force: true });
  });
  afterEach(() => {
    answerFromHomeIndex(null);
    watchMessageRows(null);
    closeMessageDb();
  });

  it("answers the dog list, cards, waiting asks, pending requests, attachment owners and recent work the same as the home's database", () => {
    const { reads } = homeIndex(["a", "b", "c"]);
    reads.setMode("off");
    writeChats();
    const local = answers();
    reads.setMode("on");
    expect(answers()).toEqual(local);
    expect(reads.state()).toMatchObject({ fromIndex: 15, fellBack: 0 });
    reads.setMode("compare");
    answers();
    expect(reads.state()).toMatchObject({ differed: 0 });
    expect(reads.state().same).toBe(15);
  });

  it("follows answered cards, settled requests and deleted chats", () => {
    const { reads } = homeIndex(["a", "b"]);
    reads.setMode("on");
    writeChats();
    updateMessage("a", msg("a4", 260, { role: "bot", kind: "options", text: null, card: { requestType: "permission", tool: "mac_run", requestId: "r1", answered: "allow" } } as unknown as Partial<Message>));
    updateMessage("b", msg("b2", 60, { requestPending: true, requestCancelled: true } as Partial<Message>));
    expect(openPermissionCards()).toEqual([]);
    expect(hasPendingRequest("b", "/nope")).toBe(false);
    deleteThread("b");
    expect(threadHasWaitingAsk("b")).toBeNull();
    expect(reads.state().fellBack).toBeGreaterThan(0);
  });

  it("answers a chat's recent messages from its kept tail, and the home's database when the tail is too short", () => {
    const { reads } = homeIndex(["t"]);
    reads.setMode("off");
    for (let i = 1; i <= 250; i += 1) appendMessage("t", msg(`t${i}`, i, { parentId: i > 1 ? `t${i - 1}` : null } as Partial<Message>));
    const local50 = readThreadTail("t", "/nope", 50);
    const local240 = readThreadTail("t", "/nope", 240);
    reads.setMode("compare");
    readThreadTail("t", "/nope", 50);
    expect(reads.state()).toMatchObject({ compared: 1, same: 1, differed: 0 });
    reads.setMode("on");
    expect(readThreadTail("t", "/nope", 50)).toEqual(local50);
    expect(readThreadTail("t", "/nope", 240)).toEqual(local240);
    expect(readThreadTail("t", "/nope", 0)).toEqual(readThreadTail("t", "/nope", 0));
    expect(reads.state()).toMatchObject({ fromIndex: 3, fellBack: 1 });
  });

  it("answers recent messages of a chat whose messages are big, and a page of shown messages from a tail shorter than the page cap", () => {
    const { reads } = homeIndex(["big", "acts"]);
    reads.setMode("off");
    const body = "x".repeat(40_000);
    for (let i = 1; i <= 120; i += 1) appendMessage("big", msg(`g${i}`, i, { text: `${i} ${body}`, parentId: i > 1 ? `g${i - 1}` : null } as Partial<Message>));
    for (let i = 1; i <= 400; i += 1) {
      const shown = i % 4 === 0;
      appendMessage("acts", msg(`a${i}`, i, { ...(shown ? {} : { role: "bot", kind: "activity", text: null, tool: { name: "read_file", ok: true } }), parentId: i > 1 ? `a${i - 1}` : null } as unknown as Partial<Message>));
    }
    const big60 = readThreadTail("big", "/nope", 60);
    const big120 = readThreadTail("big", "/nope", 200);
    const shownLocal = readThreadTail("acts", "/nope", 1_000);
    reads.setMode("on");
    expect(readThreadTail("big", "/nope", 60)).toEqual(big60);
    expect(readThreadTail("big", "/nope", 200)).toEqual(big120);
    const enough = (messages: readonly Message[], complete: boolean) => complete || shownPageReached(messages, 30);
    const shown = readShownTail("acts", "/nope", 1_000, enough);
    expect(shown.messages.length).toBe(200);
    expect(shown.hasMore).toBe(true);
    expect(shown.messages.slice(shownPageStart(shown.messages, shown.messages.length, 30))).toEqual(shownLocal.messages.slice(shownPageStart(shownLocal.messages, shownLocal.messages.length, 30)));
    expect(reads.state()).toMatchObject({ fromIndex: 3, fellBack: 0 });
    expect(readShownTail("acts", "/nope", 1_000, (messages, complete) => complete || shownPageReached(messages, 80))).toEqual(shownLocal);
    expect(reads.state()).toMatchObject({ fromIndex: 3, fellBack: 1 });
  });

  it("reads a page of shown messages from as few kept rows as the page needs, growing the read only when a slice falls short", () => {
    const { reads } = homeIndex(["talk", "acts"]);
    reads.setMode("off");
    for (let i = 1; i <= 180; i += 1) appendMessage("talk", msg(`t${i}`, i, { parentId: i > 1 ? `t${i - 1}` : null } as Partial<Message>));
    for (let i = 1; i <= 180; i += 1) {
      const shown = i % 6 === 0;
      appendMessage("acts", msg(`a${i}`, i, { ...(shown ? {} : { role: "bot", kind: "activity", text: null, tool: { name: "read_file", ok: true } }), parentId: i > 1 ? `a${i - 1}` : null } as unknown as Partial<Message>));
    }
    const page = (threadId: string, shown: number, firstRows?: number) => {
      const tail = readShownTail(threadId, "/nope", 1_000, (messages, complete) => complete || shownPageReached(messages, shown), firstRows);
      return { read: tail.messages.length, hasMore: tail.hasMore, page: tail.messages.slice(shownPageStart(tail.messages, tail.messages.length, shown)).map((message) => message.id) };
    };
    const local = { talk: page("talk", 15), acts: page("acts", 15) };
    reads.setMode("on");
    const talk = page("talk", 15, 30);
    expect(talk).toEqual({ read: 30, hasMore: true, page: local.talk.page });
    const acts = page("acts", 15, 30);
    expect(acts.read).toBe(120);
    expect(acts.page).toEqual(local.acts.page);
    expect(reads.state()).toMatchObject({ fromIndex: 2, fellBack: 0 });
  });

  it("reads a whole chat from its kept tail when the tail holds all of it, and a longer chat from the home's database", () => {
    const { reads } = homeIndex(["s", "l", "e"]);
    reads.setMode("off");
    for (let i = 1; i <= 3; i += 1) appendMessage("s", msg(`s${i}`, i, { parentId: i > 1 ? `s${i - 1}` : null } as Partial<Message>));
    for (let i = 1; i <= 250; i += 1) appendMessage("l", msg(`l${i}`, i, { parentId: i > 1 ? `l${i - 1}` : null } as Partial<Message>));
    const small = readThread("s", "/nope");
    const long = readThread("l", "/nope");
    reads.setMode("compare");
    readThread("s", "/nope");
    expect(reads.state()).toMatchObject({ compared: 1, same: 1, differed: 0 });
    reads.setMode("on");
    expect(readThread("s", "/nope")).toEqual(small);
    expect(readThread("l", "/nope")).toEqual(long);
    expect(reads.state()).toMatchObject({ fromIndex: 1, fellBack: 1 });
    expect(reads.state().fellBackBy.whole).toEqual({ notFed: 0, unanswered: 1 });
    expect(readThread("e", "/nope")).toEqual({ messages: [], activeLeafId: null });
  });

  it("answers whether a chat has a card waiting on someone among its last messages, the same as reading those messages", () => {
    const { reads } = homeIndex(["w"]);
    reads.setMode("off");
    appendMessage("w", msg("w1", 1, { role: "bot", kind: "options", text: null, card: { requestId: "r1", tool: "mac_run" } } as unknown as Partial<Message>));
    for (let i = 2; i <= 50; i += 1) appendMessage("w", msg(`w${i}`, i, { parentId: `w${i - 1}` } as Partial<Message>));
    const store = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));
    const local = [store.openInTail("w", 40), store.openInTail("w", 60)];
    expect(local).toEqual([false, true]);
    reads.setMode("on");
    const fresh = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));
    expect([fresh.openInTail("w", 40), fresh.openInTail("w", 60)]).toEqual(local);
    updateMessage("w", msg("w1", 1, { role: "bot", kind: "options", text: null, card: { requestId: "r1", tool: "mac_run", answered: "allow" } } as unknown as Partial<Message>));
    expect(new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" })).openInTail("w", 60)).toBe(false);
    expect(reads.state().fellBackBy.open).toBeUndefined();
  });

  it("remembers who last wrote in a chat as a person, leaving out dogs' asks", () => {
    const index = new ChatIndex(":memory:");
    const note = (id: string, extra: Record<string, unknown>) => { const message = { id, at: 1, role: "user", kind: "text", text: id, ...extra }; index.note("r", message, JSON.stringify(message)); };
    note("1", { sender: { id: "guest-a" } });
    note("2", { sender: { id: "dog-x" }, peerAsk: { botId: "x", name: "X" } });
    note("3", { role: "bot", sender: { id: "bot" } });
    expect(index.lastSender("r")).toBe("guest-a");
    note("4", { sender: { id: "owner" } });
    expect(index.lastSender("r")).toBe("owner");
  });

  it("starts its kept tails again, and fills every chat again, when the kept size changes", () => {
    const folder = mkdtempSync(join(tmpdir(), "chat-index-"));
    try {
      const file = join(folder, "chat-index.db");
      const first = new ChatIndex(file);
      const message = { id: "m1", at: 1, role: "user", kind: "text", text: "hi" };
      first.note("c", message, JSON.stringify(message));
      first.setLeaf("c", "m1");
      first.markFed("c");
      first.close();
      const raw = new DatabaseSync(file);
      raw.exec("UPDATE meta SET value = 'tail:200:1000000' WHERE key = 'shape'");
      raw.close();
      const again = new ChatIndex(file);
      expect(again.isFed("c")).toBe(false);
      expect(again.tail("c", 5)).toBeNull();
      again.close();
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("answers from the home's database when it cannot yet tell whether a chat started since it began watching", () => {
    const index = new ChatIndex(":memory:");
    const reads = new IndexReads({ index, knownChats: () => ["n"], startedSinceWatch: () => { throw new TypeError("Cannot read properties of undefined (reading 'botByThread')"); } });
    reads.setMode("on");
    expect(reads.answer("latest", ["n"], () => "home", () => "index")).toBe("home");
    expect(reads.state().fellBackBy.latest).toEqual({ notFed: 1, unanswered: 0 });
  });

  it("answers from the home's database for chats it has not been fed yet, and counts it", () => {
    const index = new ChatIndex(":memory:");
    const reads = new IndexReads({ index, knownChats: () => ["a", "b"] });
    answerFromHomeIndex(reads);
    reads.setMode("on");
    writeChats();
    expect(openPermissionCards().map((row) => row.message.id)).toEqual(["a4"]);
    expect(reads.state()).toMatchObject({ fromIndex: 0, fellBack: 1 });
  });

  it("is fed from the chat objects, and feeds a chat again when it was written while being fed", async () => {
    const index = new ChatIndex(":memory:");
    const reads = new IndexReads({ index, knownChats: () => ["a"] });
    reads.setMode("on");
    const object = [msg("a1", 1), msg("a2", 2, { role: "bot", kind: "options", text: null, card: { requestType: "permission", requestId: "q" } } as unknown as Partial<Message>)]
      .map((message, ord) => ({ id: message.id, json: JSON.stringify(message), ord: ord + 1 }));
    let pages = 0;
    const feeder: ChatIndexFeeder = new ChatIndexFeeder({
      reads,
      knownChats: () => ["a"],
      pending: () => false,
      settle: async () => {},
      objectPages: async (_threadId, after) => {
        pages += 1;
        if (pages === 1) {
          const answered = { ...JSON.parse(object[1]!.json), card: { requestType: "permission", requestId: "q", answered: "deny" } };
          object[1] = { id: "a2", json: JSON.stringify(answered), ord: 2 };
          index.note("a", answered, object[1].json);
          feeder.touch("a");
        }
        return { rows: object.filter((row) => row.ord > after), more: false, leaf: "a2" };
      },
    });
    await feeder.run();
    expect(index.isFed("a")).toBe(true);
    expect(pages).toBe(2);
    expect(index.openCards()).toEqual([]);
    expect(index.tail("a", 5)).toEqual({ rows: object.map((row) => row.json), hasMore: false, leaf: "a2" });
    expect(index.stats("a")).toEqual({ count: 2, bytes: object.reduce((sum, row) => sum + row.json.length, 0) });
  });
});
