import { describe, expect, it } from "vitest";
import { ServedNotices } from "./served-notices.ts";

const USED_UP = "Today's free Grok is used up or unavailable, so DeepSeek V4.1 Flash is answering.";
const BACK = "Free Grok is answering again.";

describe("ServedNotices", () => {
  it("says a fallback once per chat, says when the chosen model is back, and says a later fallback again", () => {
    const notices = new ServedNotices();
    const said = [
      { notice: USED_UP }, { notice: USED_UP }, { back: BACK }, { back: BACK }, { notice: USED_UP },
    ].map((turn) => notices.next("chat", turn));
    expect(said).toEqual([USED_UP, undefined, BACK, undefined, USED_UP]);
  });

  it("says nothing when the chosen model answers in a chat that never fell back", () => {
    const notices = new ServedNotices();
    expect([notices.next("chat", { back: BACK }), notices.next("chat", {})]).toEqual([undefined, undefined]);
  });

  it("says a different fallback when the answering model changes", () => {
    const notices = new ServedNotices();
    const other = "Claude Haiku 5.5 is answering instead of free Grok.";
    expect([notices.next("chat", { notice: USED_UP }), notices.next("chat", { notice: other })]).toEqual([USED_UP, other]);
  });

  it("keeps each chat apart and forgets the oldest chat past its limit", () => {
    const notices = new ServedNotices(2);
    expect(notices.next("a", { notice: USED_UP })).toBe(USED_UP);
    expect(notices.next("b", { notice: USED_UP })).toBe(USED_UP);
    expect(notices.next("c", { notice: USED_UP })).toBe(USED_UP);
    expect(notices.next("a", { back: BACK })).toBeUndefined();
    expect(notices.next("b", { back: BACK })).toBe(BACK);
  });
});
