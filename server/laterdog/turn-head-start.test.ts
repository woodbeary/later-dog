import { expect, it } from "vitest";
import { createTurnPhases, earlySnapshot, phaseField, phasesKind } from "./turn-head-start.ts";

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
