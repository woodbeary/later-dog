import { describe, expect, it } from "vitest";
import { visibleMessages, type Message } from "@/state/store";
import { chatsOverSavedCopy, queuesOverSavedCopy, withSavedCopyRows } from "./saved-copy";

const line = (id: string, at: number, parentId: string | null = null, extra: Partial<Message> = {}): Message => ({
  id,
  role: "bot",
  kind: "text",
  text: id,
  at,
  parentId,
  ...extra,
});

const first = line("m1", 1);
const second = line("m2", 2, "m1");
const third = line("m3", 3, "m2");
const ids = (messages: readonly Message[]) => messages.map((message) => message.id);

describe("a saved copy of one conversation over the rows the window holds", () => {
  it("drops nothing and moves nothing back when the copy is older", () => {
    const held = { messages: [first, second, third], activeLeafId: "m3", hasMore: false };
    const older = { messages: [{ ...first, text: "as saved" }, second], activeLeafId: "m2", hasMore: true };
    expect(withSavedCopyRows(held, older)).toEqual(held);
  });

  it("adds rows the window has not seen and follows them from the newest one", () => {
    const held = { messages: [second, third], activeLeafId: "m3", hasMore: true };
    const copy = { messages: [first, third, line("m4", 4, "m3")], activeLeafId: "m4", hasMore: false };
    const merged = withSavedCopyRows(held, copy);
    expect(ids(merged.messages)).toEqual(["m1", "m2", "m3", "m4"]);
    expect(merged.activeLeafId).toBe("m4");
    expect(merged.hasMore).toBe(false);
  });

  it("keeps the newest row when the copy carries another branch", () => {
    const held = { messages: [first, second], activeLeafId: "m2" };
    const merged = withSavedCopyRows(held, { messages: [first, line("other", 9, "m1")], activeLeafId: "other" });
    expect(ids(merged.messages)).toEqual(["m1", "m2", "other"]);
    expect(merged.activeLeafId).toBe("m2");
  });

  it("fills a conversation that holds no rows", () => {
    const merged = withSavedCopyRows({ messages: [], hasMore: false }, { messages: [first], activeLeafId: "m1", hasMore: true });
    expect(merged).toEqual({ messages: [first], activeLeafId: "m1", hasMore: true });
  });

  it("puts a line the edge is holding in place of the unconfirmed row for the same send, with its answer", () => {
    const waiting = line("optimistic-s1", 5, "m3", { role: "user", sendId: "s1" });
    const held = { messages: [first, second, third, waiting], activeLeafId: waiting.id };
    const merged = withSavedCopyRows(held, {
      messages: [first, line("desk-s1", 4, "m2", { role: "user", sendId: "s1" }), line("desk-s1-reply", 6, "desk-s1")],
      activeLeafId: "desk-s1-reply",
    });
    expect(ids(merged.messages)).toEqual(["m1", "m2", "m3", "desk-s1", "desk-s1-reply"]);
    expect(merged.messages[3]!.parentId).toBe("m3");
    expect(merged.activeLeafId).toBe("desk-s1-reply");
  });

  it("does not repeat a send the window already holds as a confirmed row", () => {
    const confirmed = line("m4", 4, "m3", { role: "user", sendId: "s1" });
    const held = { messages: [first, second, third, confirmed], activeLeafId: "m4" };
    const merged = withSavedCopyRows(held, {
      messages: [third, line("desk-s1", 4, "m3", { role: "user", sendId: "s1" }), line("desk-s1-reply", 5, "desk-s1")],
      activeLeafId: "desk-s1-reply",
    });
    expect(merged.messages).toEqual(held.messages);
    expect(merged.activeLeafId).toBe("m4");
  });
});

describe("a saved copy that stops short of the rows the window holds", () => {
  const rows = Array.from({ length: 9 }, (_, index) => line(`g${index + 1}`, index + 1, index ? `g${index}` : null));
  const page = (from: number, to: number) => ({ messages: rows.slice(from - 1, to), activeLeafId: `g${to}`, hasMore: from > 1 });
  const preview = { messages: rows.slice(7), activeLeafId: "g9", hasMore: true };

  it("draws the saved history under the newer rows", () => {
    const merged = withSavedCopyRows(preview, page(1, 5));
    expect(ids(visibleMessages(merged))).toEqual(["g1", "g2", "g3", "g4", "g5", "g8", "g9"]);
    expect(merged.activeLeafId).toBe("g9");
    expect(merged.hasMore).toBe(false);
    expect(merged.messages.map((message) => message.parentId)).toEqual([null, "g1", "g2", "g3", "g4", "g7", "g8"]);
  });

  it("draws every saved stretch when an older page arrives after a newer one", () => {
    const merged = withSavedCopyRows(withSavedCopyRows(preview, page(4, 5)), page(1, 2));
    expect(ids(visibleMessages(merged))).toEqual(["g1", "g2", "g4", "g5", "g8", "g9"]);
  });

  it("follows the real rows once they are held", () => {
    const merged = withSavedCopyRows(withSavedCopyRows(preview, page(1, 5)), page(1, 7));
    expect(ids(visibleMessages(merged))).toEqual(ids(rows));
  });
});

describe("a saved copy of the chat list", () => {
  const chat = (id: string, threadId: string, messages: Message[], name = id) => ({ id, threadId, name, messages, activeLeafId: messages.at(-1)?.id });

  it("keeps the chats the window holds and adds the ones it does not", () => {
    const fern = chat("fern", "t-fern", [first, second], "Fern");
    const moss = chat("moss", "t-moss", [third]);
    const merged = chatsOverSavedCopy([fern, moss], [chat("fern", "t-fern", [first], "Old name"), chat("reed", "t-reed", [first])]);
    expect(merged.map((each) => each.id)).toEqual(["fern", "moss", "reed"]);
    expect(merged[0]).toMatchObject({ name: "Fern", activeLeafId: "m2", messages: [first, second] });
  });

  it("leaves a chat alone when the copy still has it on an earlier conversation", () => {
    const fern = chat("fern", "t-new", [third]);
    expect(chatsOverSavedCopy([fern], [chat("fern", "t-old", [first])])).toEqual([fern]);
  });

  it("adds waiting sends it does not know and never brings back a delivered one", () => {
    const held = { "t-fern": [{ queueId: "q1", sendId: "s1" }] };
    expect(queuesOverSavedCopy(held, {
      "t-fern": [{ queueId: "s1", sendId: "s1" }, { queueId: "q2" }, { queueId: "done" }],
      "t-moss": [],
    }, { done: true })).toEqual({ "t-fern": [{ queueId: "q1", sendId: "s1" }, { queueId: "q2" }] });
  });
});
