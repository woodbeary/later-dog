import { describe, expect, it } from "vitest";
import { RATE_BACKOFF_FORGET_MS, RATE_BACKOFF_MS, RateBackoff, backoffNotice, busyReason } from "./rate-backoff.ts";

describe("rate limits and busy models", () => {
  it("tells a short rate limit and a busy model apart from a usage limit and a sign-in", () => {
    expect(busyReason("API Error: 429 {\"type\":\"error\",\"error\":{\"type\":\"rate_limit_error\"}}")).toBe("rate_limited");
    expect(busyReason("API Error: 529 Overloaded")).toBe("overloaded");
    expect(busyReason("You've hit your session limit · resets 3am")).toBeUndefined();
    expect(busyReason("Claude AI usage limit reached|1795920000")).toBeUndefined();
    expect(busyReason("jacob needs signing in again. No prompt was sent.")).toBeUndefined();
  });

  it("backs off three times with growing waits, and starts over after a turn that works", () => {
    let now = 0;
    const backoff = new RateBackoff(() => now);
    const fail = () => { backoff.note("chat", "API Error: 429 rate_limit_error"); return backoff.ended("chat", false); };
    expect(fail()).toEqual({ busy: "rate_limited", delayMs: RATE_BACKOFF_MS[0] });
    expect(fail()?.delayMs).toBe(RATE_BACKOFF_MS[1]);
    expect(fail()?.delayMs).toBe(RATE_BACKOFF_MS[2]);
    expect(fail()).toBeUndefined();
    expect(backoff.ended("chat", true)).toBeUndefined();
    expect(fail()?.delayMs).toBe(RATE_BACKOFF_MS[0]);
    now += RATE_BACKOFF_FORGET_MS + 1;
    expect(fail()?.delayMs).toBe(RATE_BACKOFF_MS[0]);
  });

  it("does nothing for a turn that failed for another reason", () => {
    const backoff = new RateBackoff();
    backoff.note("chat", "The tool crashed");
    expect(backoff.ended("chat", false)).toBeUndefined();
  });

  it("says plainly that it is waiting, and that it is not the usage limit", () => {
    expect(backoffNotice("rate_limited", 20_000)).toBe("The account is sending too fast for the moment (a short rate limit, not its usage limit). Trying again in 20 s.");
    expect(backoffNotice("overloaded", 180_000)).toBe("The model is busy for the moment. Trying again in 3 min.");
  });
});
