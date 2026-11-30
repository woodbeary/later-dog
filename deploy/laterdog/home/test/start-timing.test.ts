import { describe, expect, it } from "vitest";
import { machineUptimeSeconds, startTiming, whenServerAnswers } from "../runtime/start-timing.mjs";

describe("timing a home's start", () => {
  it("says how long the machine was up and how long each step and the server took, leaving out steps under 50 ms", () => {
    let clock = 1_000;
    const timing = startTiming({ now: () => clock, machineUp: 12.34 });
    clock += 3_200;
    timing.mark("files needed to start");
    clock += 20;
    timing.mark("folder tool");
    clock += 14_150;
    timing.mark("server start until it answered");
    expect(timing.line(timing.sinceStart())).toBe("start: the machine had been up 12.3 s when the start script began; files needed to start 3.2 s, server start until it answered 14.2 s; the server answered 17.4 s after the start script began");
  });

  it("reads the machine's uptime, and waits for the server's health to answer", async () => {
    expect(await machineUptimeSeconds(async () => "523.75 1000.00\n")).toBe(523.75);
    expect(await machineUptimeSeconds(async () => { throw new Error("no proc"); })).toBeGreaterThan(0);
    let calls = 0;
    const fetcher = (async () => { calls += 1; if (calls < 3) throw new Error("refused"); return new Response("{}", { status: 200 }); }) as unknown as typeof fetch;
    expect(await whenServerAnswers(8799, { fetcher, intervalMs: 1 })).toBe(true);
    expect(calls).toBe(3);
    expect(await whenServerAnswers(8799, { fetcher, intervalMs: 1, alive: () => false })).toBe(false);
  });
});
