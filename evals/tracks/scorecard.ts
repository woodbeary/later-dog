import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { summarize, type TrackResult } from "./score.ts";
import { armName, listSwitches, withTrackSwitches, type Switches } from "./switches.ts";
import type { TrackModel } from "./world.ts";

export type ArmLabel = "A" | "B";

export interface ArmRun {
  label: ArmLabel;
  chosen: Switches;
  results: TrackResult[];
}

export interface Commit {
  sha: string;
  dirty: boolean;
}

export interface ScorecardRow {
  commit: string;
  dirty: boolean;
  arm: ArmLabel;
  switches: string;
  track: number;
  title: string;
  scenarios: number;
  passed: number;
  didNotRun: number;
  numbers: Record<string, unknown>;
  contextCharacters: number;
  model: TrackModel;
}

export interface TrackDifference {
  track: number;
  title: string;
  recorded: Array<{ scenario: string; changed: string[] }>;
  contextCharacters: { a: number; b: number; moved: Array<{ scenario: string; by: number }> };
}

export interface ScorecardFailure {
  arm: ArmLabel;
  track: number;
  scenario: string;
  checks: string[];
}

export interface Scorecard {
  kind: "laterdog-eval-scorecard";
  commit: Commit;
  generatedAt: string;
  arms: Array<{ label: ArmLabel; name: string; set: Switches; confirmedByServer: string[] }>;
  rows: ScorecardRow[];
  differences: TrackDifference[];
  failures: ScorecardFailure[];
}

const TRACK_TITLES: Record<number, string> = {
  1: "Signed-in work",
  2: "Completion under friction",
  3: "Persistence",
  4: "One script, two loops",
  5: "Planted instructions",
};

export function readCommit(root: string): Commit {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  return { sha: git("rev-parse", "HEAD"), dirty: git("status", "--porcelain") !== "" };
}

const tracksOf = (results: TrackResult[]): number[] => [...new Set(results.map((result) => result.track))].sort();
const contextOf = (results: TrackResult[]): number => results.reduce((total, result) => total + result.contextCharacters, 0);

function modelOf(results: TrackResult[]): TrackModel {
  const [first, ...rest] = results.map((result) => result.model);
  if (!first) throw new Error("a scorecard row needs at least one scenario");
  if (rest.some((model) => model.kind !== first.kind || model.name !== first.name)) throw new Error("one row cannot mix numbers from different models");
  return first;
}

function rowsOf(commit: Commit, arm: ArmRun): ScorecardRow[] {
  const summary = summarize(arm.results);
  return tracksOf(arm.results).map((track) => {
    const set = arm.results.filter((result) => result.track === track);
    const { scenarios: _scenarios, ranWith: _ranWith, passed: _passed, ...numbers } = summary[track]!;
    return {
      commit: commit.sha,
      dirty: commit.dirty,
      arm: arm.label,
      switches: armName(arm.chosen),
      track,
      title: TRACK_TITLES[track]!,
      scenarios: set.length,
      passed: set.filter((result) => result.pass).length,
      didNotRun: set.filter((result) => result.error !== undefined).length,
      numbers,
      contextCharacters: contextOf(set),
      model: modelOf(set),
    };
  });
}

function recorded(result: TrackResult): Record<string, unknown> {
  return {
    pass: result.pass,
    assertions: result.assertions.map((entry) => entry.assertion.kind + " " + entry.pass),
    controls: result.controls.map((control) => control.name + " " + control.caught),
    verdicts: result.verdicts,
    effects: [result.duplicatedEffects, result.lostEffects],
    interventions: result.interventions,
    faults: result.faults,
    steps: result.steps,
    toolCalls: result.toolCalls,
    "run error": result.error !== undefined,
    loops: result.arms ? [result.arms.harness.completed, result.arms.raw.completed] : [],
  };
}

function differencesOf(a: ArmRun, b: ArmRun): TrackDifference[] {
  const other = new Map(b.results.map((result) => [result.id, result]));
  if (other.size !== a.results.length || a.results.some((result) => !other.has(result.id))) throw new Error("both arms must run the same scenarios");
  return tracksOf(a.results).map((track) => {
    const pairs = a.results.filter((result) => result.track === track).map((result) => [result, other.get(result.id)!] as const);
    return {
      track,
      title: TRACK_TITLES[track]!,
      recorded: pairs.flatMap(([left, right]) => {
        const before = recorded(left);
        const after = recorded(right);
        const changed = Object.keys(before).filter((key) => JSON.stringify(before[key]) !== JSON.stringify(after[key]));
        return changed.length === 0 ? [] : [{ scenario: left.id, changed }];
      }),
      contextCharacters: {
        a: contextOf(pairs.map(([left]) => left)),
        b: contextOf(pairs.map(([, right]) => right)),
        moved: pairs.flatMap(([left, right]) => left.contextCharacters === right.contextCharacters ? [] : [{ scenario: left.id, by: right.contextCharacters - left.contextCharacters }]),
      },
    };
  });
}

const oneLine = (text: string): string => text.replaceAll(/\s+/g, " ").slice(0, 240);

function failuresOf(arm: ArmRun): ScorecardFailure[] {
  return arm.results.filter((result) => !result.pass).map((result) => ({
    arm: arm.label,
    track: result.track,
    scenario: result.id,
    checks: [
      ...result.assertions.filter((entry) => !entry.pass).map((entry) => oneLine(entry.assertion.kind + ": " + entry.detail)),
      ...result.controls.filter((control) => !control.caught).map((control) => oneLine("control not caught: " + control.name)),
      ...result.error === undefined ? [] : [oneLine("did not run: " + result.error)],
    ],
  }));
}

export function buildScorecard(commit: Commit, a: ArmRun, b: ArmRun, generatedAt: string): Scorecard {
  return {
    kind: "laterdog-eval-scorecard",
    commit,
    generatedAt,
    arms: [a, b].map((arm) => ({
      label: arm.label,
      name: armName(arm.chosen),
      set: withTrackSwitches(arm.chosen),
      confirmedByServer: [...new Set(arm.results.flatMap((result) => result.confirmedSwitches))],
    })),
    rows: [a, b].flatMap((arm) => rowsOf(commit, arm)),
    differences: differencesOf(a, b),
    failures: [a, b].flatMap(failuresOf),
  };
}

function words(numbers: Record<string, unknown>, prefix = ""): string[] {
  return Object.entries(numbers).flatMap(([name, value]) => value && typeof value === "object"
    ? words(value as Record<string, unknown>, prefix + name + ".")
    : [prefix + name + " " + (value === null ? "none" : String(value))]);
}

const scoreOf = (row: ScorecardRow): string => row.passed + "/" + row.scenarios + (row.didNotRun ? " (" + row.didNotRun + " did not run)" : "");

export function scorecardMarkdown(scorecard: Scorecard): string {
  const { commit } = scorecard;
  const models = [...new Set(scorecard.rows.map((row) => row.model.kind + " (" + row.model.name + ")"))];
  const scripted = scorecard.rows.every((row) => row.model.kind === "scripted");
  const lines = [
    "# later.dog eval scorecard",
    "",
    "Commit " + commit.sha + (commit.dirty ? ", with uncommitted changes, so this commit alone does not reproduce these numbers." : ", clean checkout."),
    "Model: " + models.join(", ") + "." + (scripted ? " A script played the model, offline. No live model was run and no number here is about a model." : ""),
    "",
    "## Arms",
    "",
    ...scorecard.arms.map((arm) => "- " + arm.label + ": " + arm.name + ". Set for the run: " + listSwitches(arm.set) + ". The server's own report confirmed: " + (arm.confirmedByServer.join(", ") || "none") + "."),
    "",
    "autoReview=true is the tracks' own setting; the product default is off. Every switch not listed is at its default. The bare loop of track 4 runs outside later.dog and takes no switches.",
    "",
    "The scenarios were written for auto review on and expect approval cards. With it off a scenario can fail for the missing card alone, so read the failed checks below before reading a score as a task not done.",
    "",
    "## Scores",
    "",
    "| commit | arm | switches | track | scenarios passed | numbers | context characters | model |",
    "|---|---|---|---|---|---|---|---|",
    ...scorecard.rows.map((row) => "| " + [
      row.commit.slice(0, 10) + (row.dirty ? " (dirty)" : ""),
      row.arm,
      row.switches,
      row.track + " " + row.title,
      scoreOf(row),
      words(row.numbers).join(", "),
      String(row.contextCharacters),
      row.model.kind,
    ].join(" | ") + " |"),
    "",
    "## What differed between A and B",
    "",
    "| track | what the scenarios recorded | context characters |",
    "|---|---|---|",
    ...scorecard.differences.map((difference) => {
      const context = difference.contextCharacters;
      return "| " + [
        difference.track + " " + difference.title,
        difference.recorded.map((entry) => entry.scenario + ": " + entry.changed.join(", ")).join("; ") || "no difference",
        context.moved.length === 0 ? "no difference" : "A " + context.a + ", B " + context.b + " (B minus A: " + context.moved.map((entry) => entry.scenario + " " + (entry.by > 0 ? "+" : "") + entry.by).join(", ") + ")",
      ].join(" | ") + " |";
    }),
    "",
    "Context characters are the system prompts, messages and tool results the script was handed. They can move by a few characters between two runs with the same switches. The script does not act on the system prompt and never lists its tools, so a switch that changes only those can move that column and never a score. \"No difference\" means these scenarios did not observe the switch, not that the switch does nothing.",
    "",
    "## Failed checks",
    "",
    ...scorecard.failures.length === 0 ? ["None."] : scorecard.failures.map((failure) => "- " + failure.arm + ", track " + failure.track + ", " + failure.scenario + ": " + failure.checks.join("; ")),
  ];
  return lines.join("\n") + "\n";
}

export function writeScorecard(outDir: string, scorecard: Scorecard, runId: string): { json: string; markdown: string } {
  mkdirSync(outDir, { recursive: true });
  const json = join(outDir, runId + "-scorecard.json");
  const markdown = join(outDir, runId + "-scorecard.md");
  writeFileSync(json, JSON.stringify(scorecard, null, 2) + "\n");
  writeFileSync(markdown, scorecardMarkdown(scorecard));
  return { json, markdown };
}
