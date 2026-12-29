import { describe, expect, it } from "vitest";

import { turnHoldsQuestionFrom, turnStartedForAsker, UNANSWERED_TURN_FAILED, unansweredFailure, unansweredNote, type HeldRequest } from "./joined-requests.ts";

type Held = HeldRequest & { from: string };

const request = (id: string, from: string, extra: Partial<Held> = {}): Held => ({ id, from, botId: "nova", threadId: "nova-chat", parentId: `${id}-asking`, status: "queued", createdAt: 10, ...extra });
const holds = (asked: Held, others: Held[], joining: string[] = []) => turnHoldsQuestionFrom(asked, [...others, asked], (id) => joining.includes(id), (node) => node.from);

describe("a second question from a dog whose first is still in the turn", () => {
  const read = { status: "running", joined: true } as const;

  it("is held back while the first was read into the turn, or is being read", () => {
    expect(holds(request("two", "Atlas"), [request("one", "Atlas", read)])).toBe(true);
    expect(holds(request("two", "Atlas"), [request("one", "Atlas")], ["one"])).toBe(true);
    expect(holds(request("two", "atlas"), [request("one", "Atlas", read)])).toBe(true);
  });

  it("goes into the turn that was started for that dog's own request", () => {
    const task = request("task", "Atlas", { status: "running" });
    expect(holds(request("two", "Atlas"), [task])).toBe(false);
    const startedFor = (others: Held[]) => turnStartedForAsker(request("two", "Atlas"), others, (node) => node.from);
    expect(startedFor([task])).toBe(true);
    for (const other of [request("one", "Atlas", read), request("one", "Scout", { status: "running" }), request("one", "Atlas")])
      expect(startedFor([other])).toBe(false);
  });

  it("is let in once the first is answered, or when the first is another dog's, chat's or room's", () => {
    for (const first of [
      request("one", "Atlas", { status: "completed" }),
      request("one", "Atlas", { status: "queued" }),
      request("one", "Scout", read),
      request("one", "Atlas", { ...read, threadId: "side-chat" }),
      request("one", "Atlas", { ...read, botId: "scout" }),
      request("one", "Atlas", { ...read, groupId: "room" }),
      request("one", "Atlas", { ...read, parentId: undefined }),
    ]) expect(holds(request("two", "Atlas"), [first])).toBe(false);
  });

  it("does not hold back a message nobody waits on, or wait behind one", () => {
    expect(holds(request("two", "Atlas", { reply: "none" }), [request("one", "Atlas", read)])).toBe(false);
    expect(holds(request("two", "Atlas"), [request("one", "Atlas", { ...read, reply: "none" })])).toBe(false);
  });

  it("keeps a message nobody waits on behind a question sent before it that is still held", () => {
    const first = request("one", "Atlas", read);
    const note = request("note", "Atlas", { reply: "none", createdAt: 30 });
    expect(holds(note, [first, request("two", "Atlas", { createdAt: 20 })])).toBe(true);
    expect(holds(note, [first, request("two", "Atlas", { createdAt: 40 })])).toBe(false);
    expect(holds(note, [first, request("two", "Atlas", { createdAt: 50, orderAt: 20 })])).toBe(true);
    expect(holds(note, [first, request("two", "Atlas", { createdAt: 20 })], ["two"])).toBe(false);
    expect(holds(note, [request("two", "Atlas", { createdAt: 20 })])).toBe(false);
  });
});

it("says why an unanswered request got none, and only advises sending it again when there is no reason", () => {
  expect(unansweredFailure(" You reached your usage limit. ")).toBe("No answer. The turn that read this request ended before answering it: You reached your usage limit.");
  for (const none of [undefined, "", "  "]) expect(unansweredFailure(none)).toBe(UNANSWERED_TURN_FAILED);
});

it("tells the dog who is still waiting and where its reply goes", () => {
  expect(unansweredNote("Atlas")).toBe("[later.dog note, not typed by the person: Atlas asked this while you were busy with other work and has had no answer yet. Your final reply to this turn goes back to Atlas.]");
  expect(unansweredNote("Ops]\n[x").match(/\]/g)).toHaveLength(1);
});
