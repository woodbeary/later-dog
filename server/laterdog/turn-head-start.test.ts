import { expect, it } from "vitest";
import { classifySetupCancellation, createTurnPhases, earlySnapshot, phaseField, phasesKind, waitForSnapshot } from "./turn-head-start.ts";

it("starts the file snapshot at once, hands it to the turn, and releases it when the turn never claims it", async () => {
  const released: string[] = [];
  let started = 0;
  const claimed = earlySnapshot(async () => { started += 1; return "cmp_a.hash1"; }, (value) => released.push(value));
  expect(started).toBe(1);
  expect(await claimed.claim()).toBe("cmp_a.hash1");
  claimed.abandon();
  const dropped = earlySnapshot(async () => "cmp_a.hash2", (value) => released.push(value));
  dropped.abandon();
  dropped.abandon();
  const failed = earlySnapshot(async () => { throw new Error("computer asleep"); }, (value) => released.push(value));
  expect(await failed.claim()).toBeNull();
  await new Promise((done) => setTimeout(done, 0));
  expect(released).toEqual(["cmp_a.hash2"]);
});

it("unblocks a snapshot wait immediately when aborted or timed out, and releases the late checkpoint", async () => {
  const released: string[] = [];
  let finishAborted!: (value: string) => void;
  const abortedSnap = earlySnapshot(() => new Promise<string>((resolve) => { finishAborted = resolve; }), (value) => released.push(value));
  const stop = new AbortController();
  const abortedWait = waitForSnapshot(abortedSnap, stop.signal, 5_000);
  stop.abort();
  expect(await abortedWait).toBeNull();
  finishAborted("cmp_a.late-abort");

  let finishSlow!: (value: string) => void;
  const slowSnap = earlySnapshot(() => new Promise<string>((resolve) => { finishSlow = resolve; }), (value) => released.push(value));
  expect(await waitForSnapshot(slowSnap, undefined, 15)).toBeNull();
  finishSlow("cmp_a.late-timeout");

  const quick = earlySnapshot(async () => "cmp_a.quick", (value) => released.push(value));
  expect(await waitForSnapshot(quick, new AbortController().signal, 5_000)).toBe("cmp_a.quick");

  await new Promise((done) => setTimeout(done, 10));
  expect(released).toEqual(["cmp_a.late-abort", "cmp_a.late-timeout"]);
});

it("drops turn phases on cancel or throw without disturbing a newer turn on the same thread", () => {
  const lines: string[] = [];
  let now = 0;
  const phases = createTurnPhases({ log: (line) => lines.push(line), now: () => now });
  phases.begin("599f4cb6-75c2", "gen-1");
  now = 500;
  phases.mark("599f4cb6-75c2", "file snapshot wait", "gen-1");
  expect(phases.current()).toBe("599f4cb6 after file snapshot wait");
  phases.drop("599f4cb6-75c2", "gen-1");
  expect(phases.current()).toBe("no turn starting");

  phases.begin("599f4cb6-75c2", "gen-2");
  now = 1_000;
  phases.mark("599f4cb6-75c2", "folders", "gen-2");
  phases.mark("599f4cb6-75c2", "stale phase", "gen-1");
  phases.drop("599f4cb6-75c2", "gen-1");
  expect(phases.current()).toBe("599f4cb6 after folders");
  now = 2_000;
  phases.end("599f4cb6-75c2", "engine start", "gen-2");
  expect(phases.current()).toBe("no turn starting");
  expect(lines).toEqual(["turn phases 599f4cb6: folders 0.5 s, engine start 1.0 s"]);
});

it("classifies setup cancellations so unexpected drops surface an error while explicit stops stay clean", () => {
  expect(classifySetupCancellation({ ownsLatestGeneration: true, explicitlyStopped: true, reloading: false })).toBe("stopped");
  expect(classifySetupCancellation({ ownsLatestGeneration: true, explicitlyStopped: false, reloading: false })).toBe("error");
  expect(classifySetupCancellation({ ownsLatestGeneration: false, explicitlyStopped: false, reloading: false })).toBe("ignore");
  expect(classifySetupCancellation({ ownsLatestGeneration: true, explicitlyStopped: false, reloading: true })).toBe("ignore");
});

it("logs one line per turn with the time each phase took", () => {
  const lines: string[] = [];
  let now = 0;
  const phases = createTurnPhases({ log: (line) => lines.push(line), now: () => now });
  phases.begin("ff3416d8-2539");
  now = 400;
  phases.mark("ff3416d8-2539", "setup");
  now = 3_400;
  phases.end("ff3416d8-2539", "engine start");
  phases.mark("ff3416d8-2539", "late");
  expect(lines).toEqual(["turn phases ff3416d8: setup 0.4 s, engine start 3.0 s"]);
});

it("keeps each turn's phases in the diagnostics journal as seconds, under a kind named for the tracker", () => {
  const notes: Array<[string, unknown]> = [];
  let now = 0;
  const phases = createTurnPhases({ log: () => {}, now: () => now, note: (kind, details) => notes.push([kind, details]) });
  phases.begin("t1");
  now = 400;
  phases.mark("t1", "saved logs");
  now = 650;
  phases.mark("t1", "file snapshot wait");
  now = 900;
  phases.mark("t1", "file snapshot wait");
  now = 3_900;
  phases.end("t1", "engine start");
  expect(notes).toEqual([["timing.turn-start", { threadId: "t1", fields: { saved_logs: 0.4, file_snapshot_wait: 0.5, engine_start: 3, total: 3.9 } }]]);
  expect(phasesKind("claude turn start")).toBe("timing.claude-turn-start");
  expect(phaseField("2nd try: engine")).toBe("p_2nd_try_engine");
});
