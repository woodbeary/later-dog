import { describe, expect, it, vi } from "vitest";

import { ownerOnlyConversation, reportFromOthers } from "../cloud-lending.ts";
import type { Message } from "../store.ts";
import { ChatIndex } from "./chat-index.ts";
import { IndexReads } from "./chat-index-reads.ts";
import { OwnerOnlyThreads } from "./owner-only-threads.ts";

const OWNER = "p_owner000000000000000000";
const GUEST = "p_guest000000000000000000";
const line = (id: string, extra: Partial<Message>): Message => ({ id, at: Number(id.replace(/\D/g, "")) || 1, role: "bot", kind: "text", text: `line ${id}`, ...extra } as Message);

const chats: Record<string, Message[]> = {
  owner: [
    line("m1", { role: "user", text: "please build it", sender: { id: OWNER } as Message["sender"] }),
    line("m2", { text: "a long reply ".repeat(400) }),
    line("m3", { kind: "options", card: { requestId: "r1", answered: "allow", answeredBy: { kind: "person", person: OWNER } } as unknown as Message["card"] }),
  ],
  guest: [
    line("g1", { role: "user", text: "hi", sender: { id: OWNER } as Message["sender"] }),
    line("g2", { text: "reply" }),
    line("g3", { role: "user", text: "me too", sender: { id: GUEST } as Message["sender"] }),
  ],
  "guest-card": [
    line("c1", { role: "user", text: "go", sender: { id: OWNER } as Message["sender"] }),
    line("c2", { kind: "options", card: { requestId: "r2", answered: "deny", answeredBy: { kind: "person", person: GUEST } } as unknown as Message["card"] }),
  ],
  webhook: [
    line("w1", { role: "user", text: "posted", webhookPost: true } as Partial<Message>),
  ],
  routine: [
    line("r1", { kind: "routine.run", routineRun: { routineId: "x", runId: "y" }, ownersRoutine: false } as Partial<Message>),
  ],
  "peer-ask": [
    line("p1", { role: "user", text: "from another dog", peerAsk: { name: "Sol" } } as Partial<Message>),
  ],
};

const owner = (person: string | undefined) => person === OWNER;
const answerer = (card: { answeredBy?: { person?: string } }) => card.answeredBy?.person;
const decide = (thread: readonly Message[], ownersOwnDogs = true) =>
  ownerOnlyConversation(thread as never, owner, answerer as never, undefined, ownersOwnDogs) && !thread.some((message) => reportFromOthers(message as never, () => true));

function indexed(): ChatIndex {
  const index = new ChatIndex(":memory:");
  for (const [threadId, messages] of Object.entries(chats)) {
    for (const message of messages) index.note(threadId, message as never, JSON.stringify(message));
    index.markFed(threadId);
  }
  return index;
}

describe("the owner-only check from the home index", () => {
  it("keeps only the lines the check looks at, without their text", () => {
    const index = indexed();
    const kept = index.ownerLines("owner").map((json) => JSON.parse(json));
    expect(kept.map((message) => message.id)).toEqual(["m1", "m3"]);
    expect(kept[0].text).toBeUndefined();
    expect(kept[0].sender).toEqual({ id: OWNER });
    index.forget("owner");
    expect(index.ownerLines("owner")).toEqual([]);
  });

  it("decides every chat the same way from those lines as from the whole chat", () => {
    const index = indexed();
    for (const ownersOwnDogs of [true, false]) {
      for (const [threadId, messages] of Object.entries(chats)) {
        const fromLines = decide(index.ownerLines(threadId).map((json) => JSON.parse(json)), ownersOwnDogs);
        expect({ threadId, ownersOwnDogs, owner: fromLines }).toEqual({ threadId, ownersOwnDogs, owner: decide(messages, ownersOwnDogs) });
      }
    }
    expect(decide(chats.owner!)).toBe(true);
    expect(decide(chats.guest!)).toBe(false);
  });

  it("never reads the whole chat once the index answers, and still does for a chat the index has not been fed", () => {
    const index = indexed();
    const reads = new IndexReads({ index, knownChats: () => Object.keys(chats) });
    reads.setMode("on");
    const wholeThread = vi.fn((threadId: string) => chats[threadId] ?? []);
    const threads = new OwnerOnlyThreads({
      lastMessage: (threadId) => (chats[threadId] ?? []).at(-1),
      wholeThread,
      decide: (_threadId, thread) => decide(thread),
      answer: (threadId, whole) => reads.answer<boolean>("owner", [threadId], whole, (from) => decide(from.ownerLines(threadId).map((json) => JSON.parse(json)))),
    });
    expect(threads.ownerOnly("owner")).toBe(true);
    expect(threads.ownerOnly("guest")).toBe(false);
    expect(wholeThread).not.toHaveBeenCalled();
    chats["new"] = [line("n1", { role: "user", text: "new", sender: { id: OWNER } as Message["sender"] })];
    expect(threads.ownerOnly("new")).toBe(true);
    expect(wholeThread).toHaveBeenCalledWith("new");
    expect(reads.state().fellBackBy.owner).toEqual({ notFed: 1, unanswered: 0 });
    delete chats["new"];
  });

  it("forgets a line's place in the check when an edit makes it one the check ignores", () => {
    const index = new ChatIndex(":memory:");
    const card = line("k1", { kind: "options", card: { requestId: "r", answered: "allow", answeredBy: { kind: "person", person: GUEST } } as unknown as Message["card"] });
    index.note("t", card as never, JSON.stringify(card));
    expect(index.ownerLines("t")).toHaveLength(1);
    const reopened = { ...card, card: { requestId: "r" } };
    index.note("t", reopened as never, JSON.stringify(reopened));
    expect(index.ownerLines("t")).toEqual([]);
  });
});

describe("chats started since the server started", () => {
  it("are answered from the home index before anything has fed them, since every write to them went through it", () => {
    const index = new ChatIndex(":memory:");
    const fresh = new Set(["started-here"]);
    const reads = new IndexReads({ index, knownChats: () => ["started-here", "older"], startedSinceWatch: (threadId) => fresh.has(threadId) });
    reads.setMode("on");
    const local = vi.fn(() => "from messages.db");
    expect(reads.answer("whole", ["started-here"], local, () => "from the index")).toBe("from the index");
    expect(reads.answer("whole", ["older"], local, () => "from the index")).toBe("from messages.db");
    expect(local).toHaveBeenCalledTimes(1);
    expect(index.isFed("started-here")).toBe(true);
  });
});
