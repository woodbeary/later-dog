import { expect, it } from "vitest";
import { busyStretches, createHoldProfiler, holdProfileLines, recordProfile } from "./hold-profile.ts";
import type { CpuProfile } from "./switch-drain.ts";

const frame = (id: number, functionName: string, children: number[] = [], url = "file:///app/index.js", lineNumber = id * 10) => ({ id, callFrame: { functionName, url, lineNumber }, children });

function profile(): CpuProfile {
  const nodes = [frame(1, "(root)", [2, 3, 6], ""), frame(2, "(idle)", [], ""), frame(3, "startTurn", [4]), frame(4, "seedFolder", [5]), frame(5, "hashFiles"), frame(6, "health")];
  const samples: number[] = [];
  const timeDeltas: number[] = [];
  const add = (id: number, count: number) => { for (let i = 0; i < count; i += 1) { samples.push(id); timeDeltas.push(2_000); } };
  add(2, 50);
  add(5, 400);
  add(4, 100);
  add(2, 50);
  add(6, 20);
  add(2, 10);
  return { nodes, samples, timeDeltas };
}

it("names what kept the main thread busy during each long stretch, with the functions inside it", () => {
  const stretches = busyStretches(profile(), 300);
  expect(stretches).toHaveLength(1);
  expect(stretches[0]).toMatchObject({ atMs: 102, ms: 1_000 });
  expect(stretches[0]!.within.slice(0, 3)).toEqual([{ frame: "seedFolder index.js:41", ms: 1_000 }, { frame: "startTurn index.js:31", ms: 1_000 }, { frame: "hashFiles index.js:51", ms: 800 }]);
  expect(stretches[0]!.self[0]).toEqual({ frame: "hashFiles index.js:51", ms: 800 });
  const lines = holdProfileLines(profile(), Date.parse("2026-11-30T07:47:00Z"), 45_000);
  expect(lines[0]).toContain("main thread busy 1040 ms");
  expect(lines[1]).toBe("hold profile: busy 1000 ms at 2026-11-30T07:47:00.102Z, inside: seedFolder index.js:41 1000 ms, startTurn index.js:31 1000 ms, hashFiles index.js:51 800 ms; itself: hashFiles index.js:51 800 ms, seedFolder index.js:41 200 ms");
});

it("profiles once when the loop is held long, logs what it found, and rests before profiling again", async () => {
  let clock = 0;
  const logged: string[] = [];
  const asked: number[] = [];
  const profiler = createHoldProfiler({ log: (line) => logged.push(line), now: () => clock, record: async (ms) => { asked.push(ms); return profile(); }, windowMs: 45_000, coolMs: 600_000 });
  expect(profiler.heard("event loop held 300 ms (a after connections)")).toBe(false);
  expect(profiler.heard("event loop held 1074 ms (a after connections)")).toBe(true);
  expect(profiler.heard("event loop held 1800 ms (a after connections)")).toBe(false);
  await new Promise((resolve) => setImmediate(resolve));
  expect(asked).toEqual([45_000]);
  expect(logged[1]).toContain("busy 1000 ms");
  clock += 60_000;
  expect(profiler.heard("event loop held 900 ms")).toBe(false);
  clock += 600_000;
  expect(profiler.heard("event loop held 900 ms")).toBe(true);
});

it("records a real profile of this process", async () => {
  const started = Date.now();
  const timer = setInterval(() => { const until = Date.now() + 20; while (Date.now() < until) Math.sqrt(Math.random()); }, 25);
  const recorded = await recordProfile(300, 1_000);
  clearInterval(timer);
  expect(recorded.nodes.length).toBeGreaterThan(1);
  expect(Date.now() - started).toBeGreaterThanOrEqual(290);
});
