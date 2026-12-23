import { describe, expect, it } from "vitest";
import { clockAheadDays, installClockAhead, shiftedDate } from "../server/testing/clock-ahead.ts";
import { clockAheadPlan, clockAheadSummary } from "./clock-ahead.mjs";

const REAL = Date;
const DAY = 24 * 60 * 60 * 1000;

describe("a clock that runs ahead", () => {
  it("moves now, and only now", () => {
    const Ahead = shiftedDate(REAL, 30 * DAY);
    const before = REAL.now() + 30 * DAY;
    const made = new Ahead();
    const counted = Ahead.now();
    const after = REAL.now() + 30 * DAY;
    for (const at of [made.getTime(), counted]) {
      expect(at).toBeGreaterThanOrEqual(before);
      expect(at).toBeLessThanOrEqual(after);
    }
    expect(Date.parse(Ahead())).toBeGreaterThanOrEqual(before - 1000);
    expect(new Ahead(0).getTime()).toBe(0);
    expect(new Ahead("2026-01-02T03:04:05Z").toISOString()).toBe("2026-01-02T03:04:05.000Z");
    expect(Ahead.UTC(2026, 0, 1)).toBe(REAL.UTC(2026, 0, 1));
    expect(Ahead.parse("2026-01-01T00:00:00Z")).toBe(REAL.UTC(2026, 0, 1));
  });

  it("still recognises the dates that Node makes itself", () => {
    const Ahead = shiftedDate(REAL, DAY);
    expect(new REAL(0)).toBeInstanceOf(Ahead);
    expect(new Ahead()).toBeInstanceOf(REAL);
  });

  it("shifts the global clock once however often it is installed, and not at all without days", () => {
    const was = globalThis.Date;
    try {
      installClockAhead(undefined);
      const real = Date.now();
      installClockAhead("7");
      installClockAhead("7");
      expect(Math.round((Date.now() - real) / DAY)).toBe(7);
      installClockAhead("");
      expect(Math.round((Date.now() - real) / DAY)).toBe(0);
    } finally {
      globalThis.Date = was;
    }
  });

  it("refuses a value that is not a number of days", () => {
    expect(clockAheadDays(" 30 ")).toBe(30);
    expect(() => clockAheadDays("soon")).toThrow("LATERDOG_CLOCK_AHEAD_DAYS");
  });

  it("runs 7 and 30 days in one shuffled order and names the run that failed", () => {
    const plan = clockAheadPlan(["server/a.test.ts"], () => 4);
    expect(plan.runs?.map((run) => run.days)).toEqual([7, 30]);
    expect(plan.runs?.[0]?.args).toEqual(["run", "--sequence.shuffle.files", "--sequence.seed=4", "server/a.test.ts"]);
    expect(clockAheadPlan(["--days", "90", "--seed", "8"]).runs?.map((run) => [run.days, run.args[2]])).toEqual([[90, "--sequence.seed=8"]]);
    expect(clockAheadPlan(["--days", "0"]).error).toContain("--days");
    expect(clockAheadSummary([{ days: 7, code: 0 }, { days: 30, code: 1 }], 4)).toBe("CLOCK-AHEAD: FAIL +30 days (seed 4)");
    expect(clockAheadSummary([{ days: 7, code: 0 }, { days: 30, code: 0 }], 4)).toBe("CLOCK-AHEAD: PASS +7 days, +30 days (seed 4)");
  });
});
