import { describe, expect, it } from "vitest";

import type { Message } from "../store.ts";
import { droppedMessages, OffPath, type BranchShape } from "./off-path.ts";

const row = (id: string, parentId: string | null): Pick<Message, "id" | "parentId"> => ({ id, parentId });

describe("dropped branches", () => {
  it("drops nothing in a straight chat", () => {
    expect(droppedMessages({ messages: [row("a", null), row("b", "a"), row("c", "b")], activeLeafId: "c" })).toEqual(new Set());
  });

  it("drops the turns an edit left behind, and everything after a rewind point", () => {
    const messages = [row("root", null), row("ask1", "root"), row("reply1", "ask1"), row("ask2", "root"), row("reply2", "ask2")];
    expect(droppedMessages({ messages, activeLeafId: "reply2" })).toEqual(new Set(["ask1", "reply1"]));
    expect(droppedMessages({ messages, activeLeafId: "reply1" })).toEqual(new Set(["ask2", "reply2"]));
    expect(droppedMessages({ messages, activeLeafId: "root" })).toEqual(new Set(["ask1", "reply1", "ask2", "reply2"]));
  });

  it("survives a parent loop", () => {
    expect(droppedMessages({ messages: [row("a", "b"), row("b", "a"), row("c", null)], activeLeafId: "a" })).toEqual(new Set(["c"]));
  });
});

describe("OffPath", () => {
  it("reads a chat once, follows new messages and reads again after a branch change", () => {
    const shape: BranchShape = { messages: [row("root", null), row("ask1", "root"), row("reply1", "ask1"), row("ask2", "root")], activeLeafId: "ask2" };
    let reads = 0;
    const offPath = new OffPath(() => {
      reads += 1;
      return shape;
    });
    expect(offPath.shows("t", "reply1")).toBe(false);
    expect(offPath.shows("t", "ask2")).toBe(true);
    expect(offPath.shows("t", "unknown")).toBe(true);
    expect(reads).toBe(1);

    const late = { id: "late", parentId: "reply1" } as Message;
    offPath.noteChange({ type: "message", threadId: "t", message: late });
    expect(offPath.shows("t", "late")).toBe(false);
    offPath.noteChange({ type: "message", threadId: "t", message: { id: "reply2", parentId: "ask2" } as Message });
    expect(offPath.shows("t", "reply2")).toBe(true);
    expect(reads).toBe(1);

    shape.activeLeafId = "reply1";
    offPath.noteChange({ type: "thread", threadId: "t", activeLeafId: "reply1" });
    expect(offPath.shows("t", "reply1")).toBe(true);
    expect(offPath.shows("t", "ask2")).toBe(false);
    expect(reads).toBe(2);
  });
});
