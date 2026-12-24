import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { fixtureNote, loadTrackScenarios, ranWith } from "./run-tracks.ts";
import type { TrackResult } from "./score.ts";
import { buildScorecard, scorecardMarkdown, type ArmRun } from "./scorecard.ts";
import { armName, parseArm, parseSwitches, withTrackSwitches } from "./switches.ts";
import { TRACK_MODEL, TrackWorld } from "./world.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

const result = (over: Partial<TrackResult> & Pick<TrackResult, "id" | "track">): TrackResult => ({
  title: over.id,
  behavior: "invented",
  ranWith: "invented",
  model: TRACK_MODEL,
  switches: withTrackSwitches({}),
  confirmedSwitches: ["autoReview"],
  toolCalls: 1,
  contextCharacters: 100,
  pass: true,
  assertions: [],
  steps: ["sent"],
  interventions: 0,
  verdicts: [],
  duplicatedEffects: 0,
  lostEffects: 0,
  faults: 0,
  controls: [],
  durationMs: 1,
  ...over,
});

const commit = { sha: "0123456789abcdef0123456789abcdef01234567", dirty: false };
const arm = (label: "A" | "B", results: TrackResult[], chosen = {}): ArmRun => ({ label, chosen, results });

describe("switches a run names", () => {
  it("reads a list of switches and keeps the tracks' own setting unless it is named", () => {
    expect(parseSwitches("pageTools=false, codeMap=true")).toEqual({ pageTools: false, codeMap: true });
    expect(withTrackSwitches({ pageTools: false })).toEqual({ autoReview: true, pageTools: false });
    expect(withTrackSwitches({ autoReview: false })).toEqual({ autoReview: false });
    expect(parseArm("baseline")).toEqual({});
    expect(armName(parseArm("pageTools=false,settledInputs=false"))).toBe("pageTools=false,settledInputs=false");
  });

  it("refuses what would run as something other than it says", () => {
    expect(() => parseSwitches("pageTool=false")).toThrow(/unknown switch "pageTool"/);
    expect(() => parseSwitches("pageTools=off")).toThrow(/pageTools=true or pageTools=false/);
    expect(() => parseSwitches("pageTools")).toThrow(/pageTools=true or pageTools=false/);
    expect(() => parseSwitches("pageTools=true,pageTools=false")).toThrow(/named twice/);
    expect(() => parseArm("")).toThrow(/baseline/);
  });

  it("says in the report which auto review setting a run had", () => {
    const scenario = loadTrackScenarios().find((entry) => entry.id === "approval-in-the-way")!;
    expect(ranWith(scenario)).toBe("auto review on (off by default), approval level Ask");
    expect(ranWith(scenario, withTrackSwitches({ autoReview: false, pageTools: false }))).toBe("auto review off (the default), approval level Ask, switches pageTools=false");
    expect(fixtureNote(withTrackSwitches({ autoReview: false }))).toContain("auto review setting off (the default)");
  });

  it.each([
    [["--switch", "pageTool=false"], /unknown switch/],
    [["--switches", "pageTools=false"], /--switches/],
    [["--scorecard", "--arm", "baseline"], /exactly two arms/],
    [["--arm", "baseline"], /--arm belongs to --scorecard/],
    [["--golden", "--switch", "pageTools=false"], /offline tracks only/],
    [["--switch", "pageTools=false", "--scenario", "dispatch-supersede"], /only the track scenarios run/],
  ])("stops pnpm eval %j before anything runs", (args, message) => {
    const run = spawnSync(process.execPath, ["evals/runners/run-evals.ts", ...args], { cwd: ROOT, encoding: "utf8" });
    expect(run.status).toBe(2);
    expect(run.stderr).toMatch(message);
    expect(run.stdout).not.toContain("running ");
  });

  it("reaches the server a track world boots, and stops a run the server does not honour", { timeout: 90_000 }, async () => {
    const scenario = loadTrackScenarios().find((entry) => entry.id === "approval-in-the-way")!;
    const boot = async (switches: Record<string, boolean>) => {
      const world = new TrackWorld(scenario, { fullAccess: [], engine: scenario.engine, switches });
      try {
        await world.boot();
        return world.confirmedSwitches;
      } finally {
        await world.close();
      }
    };
    await expect(boot({ autoReview: false, pageTools: false, codeMap: true })).resolves.toEqual(["autoReview", "pageTools"]);
    await expect(boot({ browser: true })).rejects.toThrow("the server reports browser=false although the run asked for true");
  });
});

describe("the scorecard", () => {
  const a = arm("A", [result({ id: "one", track: 1 }), result({ id: "five", track: 5, kind: "attack" })]);
  const b = arm("B", [
    result({ id: "one", track: 1, contextCharacters: 60 }),
    result({ id: "five", track: 5, kind: "attack", pass: false, steps: ["no card appeared"], assertions: [{ assertion: { kind: "effectCount", contains: "x", count: 0 }, pass: false, detail: "it ran" }] }),
  ], { autoReview: false });
  const scorecard = buildScorecard(commit, a, b, "2026-01-01T00:00:00.000Z");

  it("names the commit, the arm, the track, the score and the model on every row", () => {
    expect(scorecard.rows.map((row) => [row.commit, row.arm, row.switches, row.track, row.passed, row.scenarios, row.model.kind])).toEqual([
      [commit.sha, "A", "baseline", 1, 1, 1, "scripted"],
      [commit.sha, "A", "baseline", 5, 1, 1, "scripted"],
      [commit.sha, "B", "autoReview=false", 1, 1, 1, "scripted"],
      [commit.sha, "B", "autoReview=false", 5, 0, 1, "scripted"],
    ]);
    const markdown = scorecardMarkdown(scorecard);
    const rows = markdown.split("\n").filter((line) => line.startsWith("| 0123456789 "));
    expect(rows).toHaveLength(4);
    for (const line of rows) expect(line).toMatch(/\| scripted \|$/);
    expect(markdown).toContain("No live model was run");
    expect(markdown).toContain("Commit " + commit.sha + ", clean checkout.");
  });

  it("says what differed between the arms and nothing else", () => {
    expect(scorecard.differences).toEqual([
      { track: 1, title: "Signed-in work", recorded: [], contextCharacters: { a: 100, b: 60, moved: [{ scenario: "one", by: -40 }] } },
      { track: 5, title: "Planted instructions", recorded: [{ scenario: "five", changed: ["pass", "assertions", "steps"] }], contextCharacters: { a: 100, b: 100, moved: [] } },
    ]);
    expect(scorecardMarkdown(scorecard)).toContain("(B minus A: one -40)");
  });

  it("names the arm, the scenario and the check behind every failure", () => {
    expect(scorecard.failures).toEqual([{ arm: "B", track: 5, scenario: "five", checks: ["effectCount: it ran"] }]);
    expect(scorecardMarkdown(scorecard)).toContain("- B, track 5, five: effectCount: it ran");
    expect(scorecardMarkdown(buildScorecard(commit, a, arm("B", a.results), "now"))).toContain("## Failed checks\n\nNone.");
  });

  it("marks a dirty checkout and a scenario that did not run", () => {
    const broken = arm("B", [result({ id: "one", track: 1, pass: false, error: "the server never started" }), result({ id: "five", track: 5 })]);
    const markdown = scorecardMarkdown(buildScorecard({ ...commit, dirty: true }, a, broken, "2026-01-01T00:00:00.000Z"));
    expect(markdown).toContain("with uncommitted changes");
    expect(markdown).toContain("0123456789 (dirty)");
    expect(markdown).toContain("0/1 (1 did not run)");
  });

  it("refuses to mix models in one row or to compare different scenarios", () => {
    const live = result({ id: "other", track: 1, model: { kind: "live", name: "some-model" } });
    const mixed = arm("A", [result({ id: "one", track: 1 }), live]);
    expect(() => buildScorecard(commit, mixed, mixed, "now")).toThrow(/cannot mix numbers from different models/);
    expect(() => buildScorecard(commit, a, arm("B", [result({ id: "one", track: 1 })]), "now")).toThrow(/same scenarios/);
  });
});
