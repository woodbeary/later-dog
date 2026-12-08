import { describe, expect, it } from "vitest";
import type { RuntimeEvent } from "../../shared/runtime-events.ts";
import { ReplyTyping } from "./reply-typing.ts";

let sequence = 0;
const event = (data: Record<string, unknown>, threadId = "chat", at = 1_000): RuntimeEvent =>
  ({ eventId: `e-${++sequence}`, provider: "claude", threadId, turnId: `${threadId}-turn`, createdAt: new Date(at).toISOString(), ...data }) as RuntimeEvent;
const words = (delta: string, threadId = "chat", at = 1_000) => event({ type: "content.delta", streamKind: "assistant_text", delta }, threadId, at);

describe("a dog types its reply", () => {
  it("starts replying at its first written words, and says so once", () => {
    const typing = new ReplyTyping();
    expect(typing.observe(event({ type: "turn.started" }))).toBe(false);
    expect(typing.since("chat")).toBeUndefined();
    expect(typing.observe(words("Sure", "chat", 2_000))).toBe(true);
    expect(typing.since("chat")).toBe(2_000);
    expect(typing.observe(words(", here it is", "chat", 2_400))).toBe(false);
    expect(typing.since("chat")).toBe(2_000);
  });

  it("waits for real words: blank pieces and an engine's own error text are not a reply", () => {
    const typing = new ReplyTyping();
    expect(typing.observe(words(""))).toBe(false);
    expect(typing.observe(words(" \n\t "))).toBe(false);
    expect(typing.observe(event({ type: "content.delta", streamKind: "assistant_text", delta: "API Error: overloaded", synthetic: true }))).toBe(false);
    expect(typing.since("chat")).toBeUndefined();
  });

  it("does not count thinking as replying", () => {
    const typing = new ReplyTyping();
    expect(typing.observe(event({ type: "content.delta", streamKind: "reasoning_text", delta: "Let me see" }))).toBe(false);
    expect(typing.since("chat")).toBeUndefined();
  });

  it.each([
    ["a tool starting", { type: "item.started", itemType: "tool", title: "Bash" }],
    ["thinking starting", { type: "item.started", itemType: "reasoning" }],
    ["the reply landing", { type: "item.completed", itemType: "assistant_text", text: "Sure, here it is" }],
    ["a tool finishing", { type: "item.completed", itemType: "tool", ok: true }],
    ["more thinking", { type: "content.delta", streamKind: "reasoning_text", delta: "hmm" }],
    ["a question for the person", { type: "request.opened", requestType: "question", tool: "AskUserQuestion", summary: "Which one?" }],
    ["a new turn", { type: "turn.started" }],
    ["the turn ending", { type: "turn.completed", ok: true }],
    ["a retry", { type: "turn.retrying", attempt: 1, delayMs: 500, reason: "overloaded" }],
    ["the engine closing", { type: "session.exited" }],
  ])("stops replying on %s, and says so once", (_, data) => {
    const typing = new ReplyTyping();
    typing.observe(words("Sure"));
    expect(typing.observe(event(data))).toBe(true);
    expect(typing.since("chat")).toBeUndefined();
    expect(typing.observe(event(data))).toBe(false);
  });

  it("keeps replying through events that are not a step", () => {
    const typing = new ReplyTyping();
    typing.observe(words("Sure", "chat", 2_000));
    for (const data of [
      { type: "item.updated", itemType: "tool", tokens: 12 },
      { type: "thread.token-usage.updated", input: 10, output: 5 },
      { type: "runtime.notice", message: "still going" },
      { type: "helper.updated", helper: { id: "h", kind: "agent", label: "Helper", state: "running", startedAt: 1 } },
    ]) expect(typing.observe(event(data)), data.type).toBe(false);
    expect(typing.since("chat")).toBe(2_000);
  });

  it("starts again after a tool, from the new words", () => {
    const typing = new ReplyTyping();
    typing.observe(words("Let me check.", "chat", 2_000));
    typing.observe(event({ type: "item.started", itemType: "tool", title: "Read" }, "chat", 3_000));
    typing.observe(event({ type: "item.completed", itemType: "tool", ok: true }, "chat", 4_000));
    expect(typing.since("chat")).toBeUndefined();
    expect(typing.observe(words("Found it:", "chat", 5_000))).toBe(true);
    expect(typing.since("chat")).toBe(5_000);
  });

  it("keeps each chat apart", () => {
    const typing = new ReplyTyping();
    typing.observe(words("One", "a", 2_000));
    typing.observe(words("Two", "b", 3_000));
    typing.observe(event({ type: "turn.completed", ok: true }, "a"));
    expect(typing.since("a")).toBeUndefined();
    expect(typing.since("b")).toBe(3_000);
  });

  it("dates a reply by the server's clock when the event's own time cannot be read", () => {
    const typing = new ReplyTyping(() => 9_000);
    typing.observe({ ...words("Sure"), createdAt: "not a time" });
    expect(typing.since("chat")).toBe(9_000);
  });

  it("forgets a chat", () => {
    const typing = new ReplyTyping();
    typing.observe(words("Sure"));
    typing.forget("chat");
    expect(typing.since("chat")).toBeUndefined();
  });
});
