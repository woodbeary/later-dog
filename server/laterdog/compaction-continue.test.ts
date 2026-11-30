import { describe, expect, it, vi } from "vitest";
import { CARRY_ON_AFTER_COMPACTION, CONTINUE_AFTER_CONTEXT, ContextCarryOn, START_FRESH_LINE, START_FRESH_NOTE, afterCompaction, checkStartFresh, contextOverflowed, startFreshTool } from "./compaction-continue.ts";

const ended = (stopReason: string | null, ok = false) => ({ type: "turn.completed", threadId: "t", ok, stopReason });

describe("a turn that reaches the model's context", () => {
  it("recognises the engines' context-limit failures and nothing else", () => {
    for (const words of [
      "API Error: 400 prompt is too long",
      "Prompt is too long",
      "Error code: 400 - context_length_exceeded",
      "This model's maximum context length is 272000 tokens",
      "input length and max_tokens exceed the context limit",
      "Codex ran out of room in the model's context window. Start a new thread or clear earlier history before retrying.",
    ]) expect(contextOverflowed(words), words).toBe(true);
    for (const words of ["usage_limit", "API Error: 529 Overloaded", "interrupted", "", null, undefined]) expect(contextOverflowed(words)).toBe(false);
  });

  it("tells the dog after every summary to carry on with the same job in the same turn", () => {
    expect(afterCompaction("")).toBe(CARRY_ON_AFTER_COMPACTION);
    expect(afterCompaction("Earlier digests")).toBe(`Earlier digests\n\n${CARRY_ON_AFTER_COMPACTION}`);
    expect(CARRY_ON_AFTER_COMPACTION).toMatch(/Never stop, report partly done or move the work to a fresh chat because the chat is long/);
  });

  it("rebuilds the chat from a summary and runs the same request again with a carry-on note, at most twice", async () => {
    const carry = new ContextCarryOn();
    const rerun = vi.fn(async () => undefined);
    const kept = { requestMessageId: "ask", rerun };
    const rewind = vi.fn();
    const notice = vi.fn();
    const steps = { take: () => kept, rewind, notice, failed: vi.fn() };
    for (let i = 0; i < 2; i += 1) {
      expect(carry.carries(ended("Prompt is too long"), kept, false)).toBe(true);
      expect(carry.resume(ended("Prompt is too long"), steps)).toBe(true);
    }
    expect(carry.carries(ended("Prompt is too long"), kept, false)).toBe(false);
    expect(carry.resume(ended("Prompt is too long"), steps)).toBe(false);
    expect(rewind).toHaveBeenCalledTimes(2);
    expect(rerun.mock.calls).toEqual([[CONTINUE_AFTER_CONTEXT], [CONTINUE_AFTER_CONTEXT]]);
    expect(notice.mock.calls[0]![0]).toMatch(/^notice: .*summarized it and carried on with the same job/);
    expect(carry.carries(ended("Prompt is too long"), { requestMessageId: "next", rerun }, false)).toBe(true);
  });

  it("leaves other failures, successes, stopped turns and turns with nothing to rerun alone", () => {
    const carry = new ContextCarryOn();
    const kept = { requestMessageId: "ask", rerun: async () => undefined };
    expect(carry.carries(ended("API Error: 529 Overloaded"), kept, false)).toBe(false);
    expect(carry.carries(ended(null, true), kept, false)).toBe(false);
    expect(carry.carries(ended("Prompt is too long"), kept, true)).toBe(false);
    expect(carry.carries(ended("Prompt is too long"), undefined, false)).toBe(false);
    expect(carry.carries({ ...ended("Prompt is too long"), type: "session.exited" }, kept, false)).toBe(false);
    const take = vi.fn(() => kept);
    expect(carry.resume(ended("usage_limit"), { take, rewind: vi.fn(), notice: vi.fn(), failed: vi.fn() })).toBe(false);
    expect(take).not.toHaveBeenCalled();
  });

  it("hears the context-limit error the engine reports before the turn ends, and forgets it once that turn is over", () => {
    const carry = new ContextCarryOn();
    const kept = { requestMessageId: "ask", rerun: async () => undefined };
    carry.note("t", "API Error: 400 prompt is too long: 1000412 tokens > 1000000 maximum");
    expect(carry.carries(ended("error"), kept, false)).toBe(true);
    carry.note("t", "Prompt is too long");
    expect(carry.carries(ended("error", true), kept, false)).toBe(false);
    expect(carry.carries(ended("error"), kept, false)).toBe(false);
    carry.note("t", "API Error: 529 Overloaded");
    expect(carry.carries(ended("error"), kept, false)).toBe(false);
  });
});

describe("a request that outgrew the context even after two rebuilds", () => {
  it("offers to start fresh once instead of leaving a plain failure", () => {
    const offer = vi.fn();
    const carry = new ContextCarryOn(2, { offer });
    const kept = { requestMessageId: "ask", rerun: vi.fn(async () => undefined) };
    const steps = { take: () => kept, rewind: vi.fn(), notice: vi.fn(), failed: vi.fn() };
    for (let i = 0; i < 2; i += 1) {
      expect(carry.carries(ended("Prompt is too long"), kept, false)).toBe(true);
      carry.resume(ended("Prompt is too long"), steps);
    }
    expect(offer).not.toHaveBeenCalled();
    expect(carry.carries(ended("Prompt is too long"), kept, false)).toBe(false);
    expect(carry.carries(ended("Prompt is too long"), kept, false)).toBe(false);
    expect(offer.mock.calls).toEqual([["t", "ask"]]);
    carry.startedFresh("t", "ask");
    expect(carry.carries(ended("Prompt is too long"), kept, false)).toBe(false);
    expect(offer).toHaveBeenCalledTimes(2);
  });

  it("never offers for a stopped turn, another failure or a turn it cannot run again", () => {
    const offer = vi.fn();
    const carry = new ContextCarryOn(0, { offer });
    expect(carry.carries(ended("Prompt is too long"), { requestMessageId: "a", rerun: vi.fn() }, true)).toBe(false);
    expect(carry.carries(ended("API Error: 529 Overloaded"), { requestMessageId: "a", rerun: vi.fn() }, false)).toBe(false);
    expect(carry.carries(ended("Prompt is too long"), { requestMessageId: "a" }, false)).toBe(false);
    expect(offer).not.toHaveBeenCalled();
  });

  it("marks the failure with a start-fresh action and checks the row before starting fresh", () => {
    const tool = startFreshTool("ask");
    expect(tool).toEqual({ name: `error: ${START_FRESH_LINE}`, ok: false, startFresh: { requestMessageId: "ask" } });
    const path = [
      { id: "ask", role: "user", kind: "text" },
      { id: "row", role: "bot", kind: "activity", tool },
    ];
    expect(checkStartFresh(path, "row", false)).toEqual({ ok: true, requestMessageId: "ask" });
    expect(checkStartFresh(path, "row", true)).toMatchObject({ ok: false, status: 409 });
    expect(checkStartFresh(path, "ask", false)).toMatchObject({ ok: false, status: 404 });
    expect(checkStartFresh([...path, { id: "later", role: "user", kind: "text" }], "row", false)).toMatchObject({ ok: false, status: 409 });
    expect(START_FRESH_NOTE).toMatch(/chose to start fresh/);
    expect(START_FRESH_NOTE).toMatch(/smaller steps/);
  });
});
