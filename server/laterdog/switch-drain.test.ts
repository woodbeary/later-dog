import { describe, expect, it } from "vitest";
import { CODE_SWITCH_HOLDER, SWITCH_DRAIN_MAX_LEASE_MS, createSwitchDrain, followSwitchFile, longestStretch, startProfileLine, summarizeProfile, switchFileUntil, type CpuProfile } from "./switch-drain.ts";

function clock() {
  const state = { at: 1_000, timers: [] as { at: number; run: () => void; live: boolean }[] };
  return {
    state,
    now: () => state.at,
    later: (run: () => void, ms: number) => {
      const timer = { at: state.at + ms, run, live: true };
      state.timers.push(timer);
      return { cancel: () => { timer.live = false; } };
    },
    advance(ms: number) {
      state.at += ms;
      for (const timer of Array.from(state.timers)) if (timer.live && timer.at <= state.at) { timer.live = false; timer.run(); }
    },
  };
}

describe("draining turns before a code switch", () => {
  it("holds no turn until something asks for a switch", () => {
    expect(createSwitchDrain().holds()).toBe(false);
  });

  it("holds new turns while a switch waits and starts the held ones once it is released", () => {
    const time = clock();
    const logs: string[] = [];
    const drain = createSwitchDrain({ now: time.now, later: time.later, log: (line) => logs.push(line) });
    let resumed = 0;
    drain.hold(CODE_SWITCH_HOLDER, 15_000);
    expect(drain.holds(() => { resumed += 1; })).toBe(true);
    expect(drain.holds(() => { resumed += 1; })).toBe(true);
    drain.release(CODE_SWITCH_HOLDER);
    expect(drain.holds()).toBe(false);
    expect(resumed).toBe(2);
    expect(logs).toEqual(["code switch: new turns wait for it while the turns already running finish", "new turns start again"]);
  });

  it("calls a resume it was handed several times only once", () => {
    const drain = createSwitchDrain();
    let resumed = 0;
    const resume = () => { resumed += 1; };
    drain.hold(CODE_SWITCH_HOLDER, 15_000);
    drain.holds(resume);
    drain.holds(resume);
    drain.release(CODE_SWITCH_HOLDER);
    expect(resumed).toBe(1);
  });

  it("lets turns start again by itself when the switch stops renewing its hold", () => {
    const time = clock();
    const drain = createSwitchDrain({ now: time.now, later: time.later });
    let resumed = 0;
    drain.hold(CODE_SWITCH_HOLDER, 15_000);
    drain.holds(() => { resumed += 1; });
    time.advance(14_999);
    expect(drain.holds()).toBe(true);
    expect(resumed).toBe(0);
    time.advance(1);
    expect(drain.holds()).toBe(false);
    expect(resumed).toBe(1);
  });

  it("keeps holding while any holder remains", () => {
    const drain = createSwitchDrain();
    let resumed = 0;
    drain.hold(CODE_SWITCH_HOLDER, 15_000);
    drain.hold("engine settings change");
    drain.holds(() => { resumed += 1; });
    drain.release(CODE_SWITCH_HOLDER);
    expect(drain.holds()).toBe(true);
    expect(drain.holders()).toEqual(["engine settings change"]);
    drain.release("engine settings change");
    expect(resumed).toBe(1);
  });

  it("keeps starting the other held turns when one of them fails to start", () => {
    const logs: string[] = [];
    const drain = createSwitchDrain({ log: (line) => logs.push(line) });
    let resumed = 0;
    drain.hold(CODE_SWITCH_HOLDER, 15_000);
    drain.holds(() => { throw new Error("no such chat"); });
    drain.holds(() => { resumed += 1; });
    drain.release(CODE_SWITCH_HOLDER);
    expect(resumed).toBe(1);
    expect(logs.at(-1)).toBe("a held turn could not start again: no such chat");
  });
});

describe("the home runtime asking the server to drain through a file only root can write", () => {
  it("holds new turns until the time the runtime wrote, and no longer", () => {
    const time = clock();
    const drain = createSwitchDrain({ now: time.now, later: time.later });
    const found = { owner: 0, text: JSON.stringify({ until: 16_000 }) };
    followSwitchFile(drain, { now: time.now, read: () => found, every: () => ({ stop: () => {} }) });
    expect(drain.holders()).toEqual([CODE_SWITCH_HOLDER]);
    time.advance(14_999);
    expect(drain.holds()).toBe(true);
    time.advance(1);
    expect(drain.holds()).toBe(false);
  });

  it("lets turns start again as soon as the runtime removes the file", () => {
    let found: { owner: number; text: string } | null = { owner: 0, text: JSON.stringify({ until: 16_000 }) };
    const time = clock();
    const drain = createSwitchDrain({ now: time.now, later: time.later });
    let resumed = 0;
    const reads: (() => void)[] = [];
    followSwitchFile(drain, { now: time.now, read: () => found, every: (run) => { reads.push(run); return { stop: () => {} }; } });
    drain.holds(() => { resumed += 1; });
    found = null;
    reads[0]!();
    expect(drain.holds()).toBe(false);
    expect(resumed).toBe(1);
  });

  it("ignores a file it did not get from root, a time already past, a lease past the longest one, and anything unreadable", () => {
    expect(switchFileUntil({ owner: 1000, text: JSON.stringify({ until: 16_000 }) }, 1_000)).toBeNull();
    expect(switchFileUntil({ owner: 0, text: JSON.stringify({ until: 999 }) }, 1_000)).toBeNull();
    expect(switchFileUntil({ owner: 0, text: "not json" }, 1_000)).toBeNull();
    expect(switchFileUntil({ owner: 0, text: JSON.stringify({ until: "soon" }) }, 1_000)).toBeNull();
    expect(switchFileUntil(null, 1_000)).toBeNull();
    expect(switchFileUntil({ owner: 0, text: JSON.stringify({ until: 10 * 60 * 60_000 }) }, 1_000)).toBe(1_000 + SWITCH_DRAIN_MAX_LEASE_MS);
  });
});

describe("what kept the server busy right after it started", () => {
  const profile: CpuProfile = {
    nodes: [
      { id: 1, callFrame: { functionName: "(root)", url: "", lineNumber: -1 }, children: [2, 3, 6] },
      { id: 2, callFrame: { functionName: "(idle)", url: "", lineNumber: -1 } },
      { id: 3, callFrame: { functionName: "startRoutines", url: "file:///app/dist-server/cloud-home-start.js", lineNumber: 9 }, children: [4] },
      { id: 4, callFrame: { functionName: "indexRuns", url: "file:///app/dist-server/cloud-home-start.js", lineNumber: 99 }, children: [5] },
      { id: 5, callFrame: { functionName: "parse", url: "", lineNumber: -1 } },
      { id: 6, callFrame: { functionName: "(garbage collector)", url: "", lineNumber: -1 } },
    ],
    samples: [2, 5, 5, 5, 4, 6, 2],
    timeDeltas: [0, 1_000, 400_000, 400_000, 400_000, 200_000, 50_000],
  };

  it("adds up self time per function, leaves idle out, and names the busiest callers", () => {
    const summary = summarizeProfile(profile);
    expect(summary.busyMs).toBe(1_400);
    expect(summary.gcMs).toBe(50);
    expect(summary.hot[0]).toEqual({ frame: "parse native", ms: 1_200, via: ["indexRuns cloud-home-start.js:100", "startRoutines cloud-home-start.js:10"] });
    expect(summary.hot[1]).toEqual({ frame: "indexRuns cloud-home-start.js:100", ms: 200, via: ["startRoutines cloud-home-start.js:10"] });
  });

  it("says it in one home log line", () => {
    expect(startProfileLine(summarizeProfile(profile, 1), 30_000)).toBe("start profile: first 30 s after start, main thread busy 1400 ms, garbage collection 50 ms; most time in: parse native 1200 ms via indexRuns cloud-home-start.js:100 < startRoutines cloud-home-start.js:10");
  });

  it("finds the longest stretch the main thread never went idle, garbage collection included, and what ran inside it", () => {
    const stretch = longestStretch(profile);
    expect(stretch).toEqual({ atMs: 1, ms: 1_450, within: [
      { frame: "indexRuns cloud-home-start.js:100", ms: 1_400 },
      { frame: "startRoutines cloud-home-start.js:10", ms: 1_400 },
    ] });
    expect(startProfileLine(summarizeProfile(profile, 1), 30_000, stretch)).toContain("longest hold 1450 ms at 0.0 s, inside: indexRuns cloud-home-start.js:100 1400 ms, startRoutines cloud-home-start.js:10 1400 ms");
  });
});
