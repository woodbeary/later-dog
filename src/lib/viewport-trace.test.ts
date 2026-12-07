import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clientDiagnostic } from "../../server/laterdog/diagnostics-journal";
import {
  countedReport,
  LANDING_REPORTS_PER_DAY,
  landingReport,
  landingTrouble,
  mayReport,
  sendLandingReport,
  ViewportTrace,
} from "./viewport-trace";

afterEach(() => vi.unstubAllGlobals());

describe("the desktop's trace of a held send", () => {
  it("keeps the newest events in order, timed from the send, and forgets the oldest past its size", () => {
    let now = 1_000;
    const trace = new ViewportTrace(3, () => now);
    trace.start();
    for (const name of ["send.start", "send.place", "send.scroll", "send.check"]) {
      now += 10;
      trace.note(name, { scrollTop: now });
    }
    expect(trace.recent()).toEqual([
      { t: 20, e: "send.place", f: { scrollTop: 1020 } },
      { t: 30, e: "send.scroll", f: { scrollTop: 1030 } },
      { t: 40, e: "send.check", f: { scrollTop: 1040 } },
    ]);
  });

  it("keeps only plain values the home accepts", () => {
    const trace = new ViewportTrace(10, () => 0);
    trace.note("Not A Name");
    trace.note("send.place", { top: 12.3456, gone: Number.NaN, label: "x".repeat(200), "bad key": 1 });
    expect(trace.recent()).toEqual([{ t: 0, e: "send.place", f: { top: 12.3, gone: null, label: "x".repeat(160) } }]);
  });
});

describe("when a landing is reported", () => {
  it("reports a held message that ended more than 2 px from its place, either way", () => {
    expect(landingTrouble({ held: true, scrollTop: 500, expectedTop: 500 })).toBeNull();
    expect(landingTrouble({ held: true, scrollTop: 502, expectedTop: 500 })).toBeNull();
    expect(landingTrouble({ held: true, scrollTop: 523, expectedTop: 500 })).toBe(23);
    expect(landingTrouble({ held: true, scrollTop: 477, expectedTop: 500 })).toBe(-23);
  });

  it("leaves alone a send the person let go of, or one with no place to compare", () => {
    expect(landingTrouble({ held: false, scrollTop: 900, expectedTop: 500 })).toBeNull();
    expect(landingTrouble({ held: true, scrollTop: 900, expectedTop: null })).toBeNull();
  });

  it("builds a report the home's diagnostics route takes", () => {
    const trace = new ViewportTrace(500, () => 0);
    for (let index = 0; index < 450; index += 1) trace.note("send.scroll", { scrollTop: index });
    const report = landingReport("off-place", "thread-1", { off: -23, scrollTop: 477, expectedTop: 500 }, trace.recent(), "0.3.50");
    expect(report.note).toBe("The held message ended 23 px below its place.");
    expect(report.events).toHaveLength(400);
    expect(clientDiagnostic.safeParse(report).success).toBe(true);
    expect(clientDiagnostic.safeParse(landingReport("row-missing", "thread-1", { tries: 3 }, [], "0.3.50")).success).toBe(true);
  });

  it("sends at most ten reports a day and starts counting again the next day", () => {
    const day = Date.parse("2026-12-07T12:00:00.000Z");
    let stored: string | null = null;
    for (let index = 0; index < LANDING_REPORTS_PER_DAY; index += 1) {
      expect(mayReport(stored, day)).toBe(true);
      stored = countedReport(stored, day);
    }
    expect(mayReport(stored, day)).toBe(false);
    expect(mayReport(stored, day + 24 * 60 * 60_000)).toBe(true);
  });

  it("posts the report once and stays quiet when the home is older or away", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(JSON.stringify({ error: "not found" }), { status: 404 }));
    vi.stubGlobal("fetch", fetch);
    const kept = new Map<string, string>();
    const storage = { getItem: (name: string) => kept.get(name) ?? null, setItem: (name: string, value: string) => void kept.set(name, value) };
    const report = landingReport("off-place", "thread-1", { off: 23 }, [], "0.3.50");
    await expect(sendLandingReport(report, Date.parse("2026-12-07T12:00:00.000Z"), storage)).resolves.toBe(false);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0]![0]).toBe("/api/diagnostics/client");
  });

  it("is wired into the transcript's send hold", () => {
    const hook = readFileSync(new URL("../hooks/use-transcript-viewport.ts", import.meta.url), "utf8");
    expect(hook).toContain('dropSendPin("row-missing");');
    expect(hook).toContain('landingReport("off-place", threadId');
    expect(hook).toContain("landingTimer.current = setTimeout(() => checkLandingRef.current(), LANDING_CHECK_MS);");
    expect(hook).not.toMatch(/releaseSend\(\)|dropSendPin\(\)/);
  });
});
