import { describe, expect, it } from "vitest";
import { neverAskOn, neverAsks, wentAheadNotice } from "./never-ask.ts";

describe("never asking on Full access", () => {
  it("is off unless the home turns it on, and only covers dogs on Full access", () => {
    expect(neverAskOn(undefined)).toBe(false);
    expect(neverAsks({}, true)).toBe(false);
    expect(neverAsks({ neverAskOnFullAccess: true }, false)).toBe(false);
    expect(neverAsks({ neverAskOnFullAccess: true }, true)).toBe(true);
  });

  it("leaves a row saying what went ahead", () => {
    expect(wentAheadNotice("send a text from your Mac", "To +15551234567\n\nRunning late"))
      .toBe("notice: Full access, so it went ahead without asking: send a text from your Mac (To +15551234567 Running late).");
  });
});
