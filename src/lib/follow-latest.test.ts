import { describe, expect, it } from "vitest";

import { FAR_FROM_LATEST_PX, isNewOwnSend, nextFollowStep, sentFromFarAbove, type NewestRowSeen } from "./follow-latest";

describe("what counts as the person's own send", () => {
  it("is the newest row becoming the person's unconfirmed message", () => {
    expect(isNewOwnSend("m9", "optimistic-a")).toBe(true);
    expect(isNewOwnSend(null, "optimistic-a")).toBe(true);
  });

  it("is not the same row, a confirmed send, a dog's row or an empty chat", () => {
    expect(isNewOwnSend("optimistic-a", "optimistic-a")).toBe(false);
    expect(isNewOwnSend("optimistic-a", "m10")).toBe(false);
    expect(isNewOwnSend("m9", "reply")).toBe(false);
    expect(isNewOwnSend("m9", null)).toBe(false);
  });
});

describe("a send from far above the newest message", () => {
  const sent = (top: number) => ({ id: "optimistic-a", top, own: true });

  it("is one whose message lands past the far line below what is on screen", () => {
    expect(sentFromFarAbove("optimistic-a", sent(1_000 + FAR_FROM_LATEST_PX + 1), 1_000)).toBe(true);
    expect(sentFromFarAbove("optimistic-a", sent(1_000 + FAR_FROM_LATEST_PX), 1_000)).toBe(false);
    expect(sentFromFarAbove("optimistic-a", sent(900), 1_000)).toBe(false);
  });

  it("is also one whose message is not drawn because later rows are held back", () => {
    expect(sentFromFarAbove("optimistic-a", { id: "m10", top: 1_000, own: false }, 1_000)).toBe(true);
    expect(sentFromFarAbove("optimistic-a", null, 1_000)).toBe(true);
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
