import { describe, expect, it } from "vitest";
import { findBrowser, gateBudget, judge, lookVerdict, productionEnv, readBudget, redrawBudget, redrawTestSkip, renderReport, SCREENS, SKINS, type LookResult } from "./desktop-look.ts";
import { readMeasures, type PerfResult } from "./desktop-perf-measures.ts";

const budget = readBudget();
const redraws = redrawBudget(budget);
const shots = SKINS.flatMap(([tone]) => SCREENS.map((screen) => ({ screen, tone, file: `${screen}-${tone}.png`, bytes: 10 })));

const SECTION: Record<string, string> = { working: "streaming", workingWithSettings: "streamingWithSettingsOpen" };

function resultMeasuring(value: (measure: string, limit: number) => number, calibrationMs = 190): PerfResult {
  const counted: Record<string, Record<string, number>> = {};
  const moved = (measure: string) => value(measure, budget.lines.find((line) => line.measure === measure)!.budget);
  for (const line of budget.lines.filter((candidate) => candidate.measure.startsWith("counted."))) {
    const [, name, field] = line.measure.split(".") as [string, string, string];
    (counted[SECTION[name] ?? name] ??= {})[field] = value(line.measure, line.budget);
  }
  return {
    calibration: { ms: calibrationMs },
    counted,
    landing: {
      cases: [
        { follow: "scrolledUp", content: { mostPx: moved("landing.scrolledUp.rowsAboveMovedPx") }, viewport: { mostPx: moved("landing.scrolledUp.rowsInViewMovedPx") } },
        { follow: "followingTheBottom", content: { mostPx: moved("landing.following.rowsAboveMovedPx") } },
      ],
    },
  };
}

const HEALTHY: Record<string, number> = {
  "counted.working.commits": 32,
  "counted.working.rendered": 5430,
  "counted.workingWithSettings.commits": 28,
  "counted.workingWithSettings.rendered": 5589,
  "counted.otherDogsWorking.commits": 44,
  "counted.otherDogsWorking.rendered": 755,
  "counted.typing.commits": 244,
  "counted.typing.rendered": 2214,
  "landing.scrolledUp.rowsAboveMovedPx": 336,
  "landing.scrolledUp.rowsInViewMovedPx": 336,
  "landing.following.rowsAboveMovedPx": 336,
};

const healthy = (over: Record<string, number> = {}, calibrationMs = 190) =>
  resultMeasuring((measure) => over[measure] ?? HEALTHY[measure]!, calibrationMs);

const look = (result: PerfResult | null, over: Partial<LookResult> = {}): LookResult => ({
  commit: "abc123456",
  changedFiles: 0,
  platform: "test",
  shots,
  pageErrors: [],
  budget,
  perf: { result, output: "Reply landing: longest task FAIL" },
  ...over,
});

describe("the look and speed report", () => {
  it("decides on redraws and pixels moved, never on a task or frame time", () => {
    expect(redraws.lines.length).toBeGreaterThan(8);
    expect(redraws.lines.map((line) => line.measure)).toContain("counted.working.rendered");
    expect(redraws.lines.map((line) => line.measure)).toContain("landing.following.rowsAboveMovedPx");
    expect(redraws.lines.filter((line) => line.kind !== "count" || /Ms|timed|slowFrames|longTasks/.test(line.measure))).toEqual([]);
  });

  it("passes a healthy tree as a task machine measured it, and lists the lines that are over there", () => {
    const report = look(healthy());
    expect(lookVerdict(report)).toEqual({ pass: true, reasons: [] });
    expect(renderReport(report)).toContain("LOOK: PASS");
    expect(renderReport(report)).toContain("- Working turn: commits: 32, budget 28");
    expect(renderReport(report)).toContain("- Reply lands, reader scrolled up: rows in view moved: 336, budget 0");
  });

  it("decides on the typing and other-dogs redraw lines only", () => {
    const gate = gateBudget(budget);
    expect(gate.lines.map((line) => line.measure).sort()).toEqual([
      "counted.otherDogsWorking.commits",
      "counted.otherDogsWorking.rendered",
      "counted.typing.commits",
      "counted.typing.rendered",
    ]);
    const failed = (planted: string) => judge(budget, resultMeasuring((measure, limit) => measure === planted ? limit + 500 : limit)).ok;
    for (const line of gate.lines) expect(failed(line.measure), line.measure).toBe(false);
    expect(failed("counted.working.commits")).toBe(true);
    expect(failed("landing.following.rowsAboveMovedPx")).toBe(true);
  });

  it("fails one extra component redrawn for each of the 119 keys typed", () => {
    expect(lookVerdict(look(healthy({ "counted.typing.rendered": 2214 + 119 }))).reasons)
      .toEqual(["Typing 119 keys: components redrawn: 2333, budget 2310"]);
    expect(lookVerdict(look(healthy({ "counted.typing.rendered": 2197 + 119 }))).pass).toBe(false);
  });

  it("judges the other-dogs lines on a busy computer too", () => {
    for (const calibrationMs of [190, 900, 1_900]) {
      expect(lookVerdict(look(healthy({ "counted.otherDogsWorking.rendered": 990 }, calibrationMs))).reasons, `${calibrationMs}`)
        .toEqual(["Four other dogs working: components redrawn: 990, budget 850"]);
    }
  });

  it("runs the redraw test wherever the other interface tests would run", () => {
    expect(redrawTestSkip("/usr/bin/chromium", true, false, null)).toBeNull();
    expect(redrawTestSkip(null, true, true, null)).toBeNull();
    expect(redrawTestSkip(null, true, false, "/bin/agent-browser")).toBeNull();
    expect(redrawTestSkip(null, true, false, null)).toContain("pinned browser");
    expect(redrawTestSkip("/usr/bin/chromium", false, true, "/bin/agent-browser")).toContain("playwright-core");
  });

  it("passes a run at the budget with every picture", () => {
    const result = resultMeasuring((_measure, limit) => limit);
    expect(Object.keys(readMeasures(result))).toEqual(expect.arrayContaining(redraws.lines.map((line) => line.measure)));
    expect(lookVerdict(look(result))).toEqual({ pass: true, reasons: [] });
    expect(renderReport(look(result))).toContain("![computer-panel dark](computer-panel-dark.png)");
  });

  it("fails one redraw line over budget, a missing picture, a page error and a speed check that never ran", () => {
    const within = resultMeasuring((_measure, limit) => limit);
    const extra = resultMeasuring((measure, limit) => measure === "counted.typing.commits" ? limit + 120 : limit, 900);
    expect(lookVerdict(look(extra)).reasons).toEqual(["Typing 119 keys: commits: 367, budget 249"]);
    expect(renderReport(look(extra))).toContain("LOOK: FAIL");
    expect(lookVerdict(look(within, { shots: shots.slice(1) })).reasons).toEqual(["no picture of chat in light"]);
    expect(lookVerdict(look(within, { pageErrors: ["boom"] })).reasons).toEqual(["page error: boom"]);
    expect(lookVerdict(look(null)).reasons).toEqual(["the speed measures did not run"]);
  });

  it("takes a named browser before a system one, and says when there is none", () => {
    expect(findBrowser({ PERF_BROWSER: "/mine" }, () => true)).toBe("/mine");
    expect(findBrowser({}, (path) => path === "/usr/bin/chromium")).toBe("/usr/bin/chromium");
    expect(findBrowser({}, () => false, "/nowhere")).toBeNull();
  });

  it("builds for production even when a test runner starts it", () => {
    expect(productionEnv({ NODE_ENV: "test", VITEST: "true", VITEST_POOL_ID: "1", PATH: "/bin" })).toEqual({ PATH: "/bin" });
  });
});
