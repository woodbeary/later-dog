import { describe, expect, it } from "vitest";

import { nextFollowStep, passedSendTop, roomBelowSend, rowWithId, SEND_TOP_GAP_PX, sendBringsToLatest, sendOutgrown, sendScrollTop, type NewestRowSeen } from "./follow-latest";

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

describe("a sent message waits just under the header", () => {
  const place = { sentTop: 1_500, contentBottom: 1_600, viewport: 800, inset: 52 };

  it("scrolls the sent row to just under the header", () => {
    expect(sendScrollTop(place)).toBe(1_500 - 52 - SEND_TOP_GAP_PX);
    expect(sendScrollTop({ sentTop: 20, inset: 52 })).toBe(0);
    expect(sendScrollTop({ sentTop: Number.NaN, inset: 52 })).toBe(0);
  });

  it("leaves exactly the room that lets the sent row reach that spot, and gives it up one for one as the reply grows", () => {
    const wanted = place.viewport - (place.inset + SEND_TOP_GAP_PX) - (place.contentBottom - place.sentTop);
    expect(roomBelowSend(place)).toBe(wanted);
    expect(roomBelowSend({ ...place, contentBottom: place.contentBottom + 120 })).toBe(wanted - 120);
    expect(roomBelowSend({ ...place, contentBottom: place.contentBottom + 5_000 })).toBe(0);
    expect(roomBelowSend({ ...place, viewport: Number.NaN })).toBe(0);
  });

  it("calls the reply outgrown only once it runs past the bottom of the held view", () => {
    const room = roomBelowSend(place);
    expect(sendOutgrown({ ...place, contentBottom: place.contentBottom + room })).toBe(false);
    expect(sendOutgrown({ ...place, contentBottom: place.contentBottom + room + 2 })).toBe(true);
  });

  it("notices the reader moving past the held spot", () => {
    expect(passedSendTop(600, 600)).toBe(false);
    expect(passedSendTop(602, 600)).toBe(true);
    expect(passedSendTop(900, null)).toBe(false);
  });

  it("finds the newest row with an id, from the end", () => {
    const row = (mid: string) => ({ dataset: { mid } });
    const rows = [row("a"), row("b"), row("a")];
    const transcript = { querySelectorAll: () => rows } as unknown as HTMLElement;
    expect(rowWithId(transcript, "a")).toBe(rows[2]);
    expect(rowWithId(transcript, "c")).toBeNull();
    expect(rowWithId(null, "a")).toBeNull();
  });
});
