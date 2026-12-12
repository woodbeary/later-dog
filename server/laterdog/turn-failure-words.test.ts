import { describe, expect, it } from "vitest";
import { NO_REPLY, TurnFailureWords, teammateOutcomeText } from "./turn-failure-words.ts";

const DAILY = "error: You've used today's free messages. They come back tomorrow, or sign in to Claude, ChatGPT, Grok or Cursor to keep going now.";

describe("what an asking dog reads when its teammate's turn fails", () => {
  it("is the failure's own words, not the stop reason", () => {
    const words = new TurnFailureWords();
    words.note("zephyr", "turn-1", DAILY);
    const failure = words.take("zephyr", "turn-1");
    expect(teammateOutcomeText({ ok: false, failure, stopReason: "error" })).toBe(DAILY.slice("error: ".length));
  });

  it("is the reply whenever there is one, and the stop reason or a plain line when nothing failed in words", () => {
    expect(teammateOutcomeText({ reply: "Done: 200 OK.", ok: false, failure: "x", stopReason: "error" })).toBe("Done: 200 OK.");
    expect(teammateOutcomeText({ ok: true, failure: "x", stopReason: "end_turn" })).toBe("end_turn");
    expect(teammateOutcomeText({ ok: false, stopReason: "interrupted" })).toBe("interrupted");
    expect(teammateOutcomeText({ ok: false })).toBe(NO_REPLY);
  });

  it("belongs to the turn that failed, once", () => {
    const words = new TurnFailureWords();
    words.note("zephyr", "turn-1", DAILY);
    expect(words.take("zephyr", "turn-2")).toBeUndefined();
    expect(words.take("zephyr", "turn-1")).toBeDefined();
    expect(words.take("zephyr", "turn-1")).toBeUndefined();
    words.note("zephyr", undefined, DAILY);
    words.note("zephyr", "turn-3", "error: ");
    expect(words.take("zephyr", "turn-3")).toBeUndefined();
  });
});
