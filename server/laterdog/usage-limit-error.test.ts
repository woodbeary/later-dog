import { describe, expect, it } from "vitest";
import { UsageLimitError, nextUtcMidnight } from "./usage-limit-error.ts";

describe("a daily limit's reset", () => {
  it("is the next midnight UTC, across months and years", () => {
    expect(nextUtcMidnight(Date.parse("2026-12-12T21:15:23Z"))).toBe("2026-12-13T00:00:00.000Z");
    expect(nextUtcMidnight(Date.parse("2026-12-13T00:00:00Z"))).toBe("2026-12-14T00:00:00.000Z");
    expect(nextUtcMidnight(Date.parse("2026-11-30T23:59:59Z"))).toBe("2026-12-01T00:00:00.000Z");
    expect(nextUtcMidnight(Date.parse("2026-12-31T08:00:00Z"))).toBe("2027-01-01T00:00:00.000Z");
  });

  it("travels with the limit's words", () => {
    const error = new UsageLimitError("You've used today's free messages.", { kind: "daily", resetsAt: "2026-12-13T00:00:00.000Z" });
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe("You've used today's free messages.");
    expect(error.limit).toEqual({ kind: "daily", resetsAt: "2026-12-13T00:00:00.000Z" });
  });
});
