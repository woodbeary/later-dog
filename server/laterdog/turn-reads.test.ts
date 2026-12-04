import { describe, expect, it } from "vitest";
import type { WireMessage } from "../../shared/wire.ts";
import { TurnReads, type TurnReadStore, unreadUserTail } from "./turn-reads.ts";

function harness(messages: WireMessage[]) {
  const patches: Array<[string, Partial<WireMessage>]> = [];
  const store: TurnReadStore = {
    messagesFor: () => messages,
    patchMessage: (_threadId, messageId, patch) => {
      const at = messages.findIndex((message) => message.id === messageId);
      if (at < 0) return null;
      patches.push([messageId, patch]);
      messages[at] = { ...messages[at]!, ...patch };
      return messages[at]!;
    },
  };
  let clock = 1_000;
  const reads = new TurnReads(store, () => clock);
  return { reads, patches, messages, tick: (to: number) => { clock = to; } };
}

const user = (id: string, extra: Partial<WireMessage> = {}): WireMessage => ({ id, role: "user", kind: "text", text: id, at: 500, ...extra });

describe("a message is read when the engine starts the turn that carries it", () => {
  it("stays unread while the home prepares the turn and is read once the engine starts it", () => {
    const { reads, messages, tick } = harness([user("m1")]);
    reads.dispatched("t1", "g1", ["m1"]);
    expect(messages[0]!.readAt).toBeUndefined();
    tick(4_000);
    expect(reads.started("t1", "g1")).toEqual(["m1"]);
    expect(messages[0]!.readAt).toBe(4_000);
  });

  it("marks every message a queued turn took in together", () => {
    const { reads, messages } = harness([user("q1"), user("q2"), { id: "b1", role: "bot", kind: "text", text: "earlier", at: 400 }]);
    reads.dispatched("t1", "g1", ["q1", "q2", "b1"]);
    expect(reads.started("t1", "g1")).toEqual(["q1", "q2"]);
    expect(messages.map((message) => message.readAt)).toEqual([1_000, 1_000, undefined]);
  });

  it("leaves a turn stopped before its engine started unread, and a later turn's start does not read it", () => {
    const { reads, messages } = harness([user("m1"), user("m2")]);
    reads.dispatched("t1", "g1", ["m1"]);
    reads.dispatched("t1", "g2", ["m2"]);
    expect(reads.started("t1", "g1")).toEqual([]);
    expect(reads.started("t1", "g2")).toEqual(["m2"]);
    expect(messages[0]!.readAt).toBeUndefined();
  });

  it("keeps the first read time when an engine starts the same turn again", () => {
    const { reads, patches, tick } = harness([user("m1", { readAt: 700 })]);
    reads.dispatched("t1", "g1", ["m1"]);
    tick(9_000);
    expect(reads.started("t1", "g1")).toEqual([]);
    expect(reads.started("t1", "g1")).toEqual([]);
    expect(patches).toEqual([]);
  });

  it("reads nothing for a turn with no message of its own", () => {
    const { reads, patches } = harness([user("m1")]);
    reads.dispatched("t1", "g1", ["m1"]);
    reads.dispatched("t1", "g2", []);
    expect(reads.started("t1", "g2")).toEqual([]);
    expect(reads.started("t1", "g1")).toEqual([]);
    expect(patches).toEqual([]);
  });
});

describe("the messages a team member's turn takes in", () => {
  const bot = (id: string, kind: WireMessage["kind"] = "text"): WireMessage => ({ id, role: "bot", kind, text: id, at: 600 });

  it("are the person's messages since the last reply, past any step rows", () => {
    expect(unreadUserTail([user("old"), bot("b1"), user("m1"), bot("tool", "activity"), user("m2")])).toEqual(["m1", "m2"]);
  });

  it("stop at a message already read, and are none right after a reply", () => {
    expect(unreadUserTail([user("m0", { readAt: 550 }), user("m1")])).toEqual(["m1"]);
    expect(unreadUserTail([user("m1"), bot("b1")])).toEqual([]);
  });
});
