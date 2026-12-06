import { describe, expect, it } from "vitest";

import { nextFollowStep, sendBringsToLatest, type NewestRowSeen } from "./follow-latest";

describe("an own send brings the chat to the latest", () => {
  it("asks for the latest when the newest row becomes the person's unconfirmed message", () => {
    expect(sendBringsToLatest("m9", "optimistic-a")).toBe(true);
    expect(sendBringsToLatest(null, "optimistic-a")).toBe(true);
  });

  it("does nothing for the same row, a confirmed send, a dog's row or an empty chat", () => {
    expect(sendBringsToLatest("optimistic-a", "optimistic-a")).toBe(false);
    expect(sendBringsToLatest("optimistic-a", "m10")).toBe(false);
    expect(sendBringsToLatest("m9", "reply")).toBe(false);
    expect(sendBringsToLatest("m9", null)).toBe(false);
  });
});

describe("a long reply keeps its start in view", () => {
  const seen = (id: string | null, holdable: boolean): NewestRowSeen => ({ key: "k", id, holdable });
  const step = (row: { id: string; top: number; own?: boolean } | null, last: NewestRowSeen | null, bottom: number, scrollTop = 0) =>
    nextFollowStep({ key: "k", bottom, scrollTop, inset: 50, row: row && { own: false, ...row }, seen: last });

  it("follows to the bottom while the reply's start stays in view, and remembers that it can be held", () => {
    expect(step({ id: "r", top: 900 }, seen("r", true), 700, 600)).toEqual({ following: true, seen: seen("r", true) });
  });

  it("stops at the reply's start once following would push it under the top edge", () => {
    expect(step({ id: "r", top: 900 }, seen("r", true), 1_400, 600)).toEqual({ following: false, top: 850, seen: seen("r", false) });
  });

  it("holds a new row whose start is in view before the scroll", () => {
    expect(step({ id: "r", top: 900 }, seen("q", false), 1_400, 600)).toMatchObject({ following: false, top: 850 });
  });

  it("follows a new row that starts above the view, such as rows folded into one", () => {
    expect(step({ id: "r", top: 300 }, seen("q", false), 1_400, 600)).toMatchObject({ following: true });
  });

  it("follows past a reply already held once or already above the edge", () => {
    expect(step({ id: "r", top: 900 }, seen("r", false), 1_400, 600)).toMatchObject({ following: true, seen: seen("r", false) });
  });

  it("never holds on the first look at a chat, in another chat, or on the person's own row", () => {
    expect(step({ id: "r", top: 900 }, null, 1_400, 600)).toMatchObject({ following: true });
    expect(nextFollowStep({ key: "other", bottom: 1_400, scrollTop: 600, inset: 50, row: { id: "r", top: 900, own: false }, seen: seen("r", true) })).toMatchObject({ following: true });
    expect(step({ id: "r", top: 900, own: true }, seen("q", false), 1_400, 600)).toMatchObject({ following: true });
  });

  it("follows an empty transcript and treats the next row as new", () => {
    expect(step(null, seen("r", true), 0)).toEqual({ following: true, seen: seen(null, false) });
  });
});
