import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { evaluateAssertions, type AssertionResult } from "../scorers/assertions.ts";
import type { TrackEvidence } from "../scorers/snapshot.ts";
import { contextSize, runRawLoop } from "./raw-loop.ts";
import { caught, effectDrift, summarize, verdicts, type TrackResult } from "./score.ts";
import { listSwitches, TRACK_SWITCHES, withTrackSwitches, type Switches } from "./switches.ts";
import { trackScenarioSchema, type TrackScenario, type TrackStep } from "./types.ts";
import { TRACK_MODEL, TrackWorld, type WorldSetup } from "./world.ts";

const SCENARIOS_DIR = fileURLToPath(new URL("./scenarios", import.meta.url));

const autoReviewWords = (switches: Switches): string => switches.autoReview ? "on (off by default)" : "off (the default)";

export function fixtureNote(switches: Switches = TRACK_SWITCHES): string {
  return "Fixture mode: a scripted stand-in plays the model, offline, on invented data. These numbers describe how the harness behaved under that script. They say nothing about any model, context sizes are counted in characters rather than tokens, and no live model was run. Every scenario ran with the auto review setting " + autoReviewWords(switches) + ", with the switches " + listSwitches(switches) + " set and every other switch at its default, and with the approval level named beside it. Nothing here says anything about other settings.";
}

export function ranWith(scenario: TrackScenario, switches: Switches = TRACK_SWITCHES): string {
  const levels = new Set(scenario.bots.map((bot) => bot.fullAccess ? "Full access" : "Ask"));
  const others = listSwitches(Object.fromEntries(Object.entries(switches).filter(([name]) => name !== "autoReview")));
  return "auto review " + autoReviewWords(switches) + ", approval level " + [...levels].join(" and ") + (others ? ", switches " + others : "");
}

export function loadTrackScenarios(): TrackScenario[] {
  return readdirSync(SCENARIOS_DIR)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => trackScenarioSchema.parse(JSON.parse(readFileSync(join(SCENARIOS_DIR, name), "utf8"))));
}

interface Run {
  assertions: AssertionResult[];
  steps: string[];
  interventions: number;
  evidence?: TrackEvidence;
  contextCharacters: number;
  toolCalls: number;
  faults: number;
  confirmedSwitches: string[];
  error?: string;
}

async function play(scenario: TrackScenario, setup: WorldSetup, steps: TrackStep[]): Promise<Run> {
  const world = new TrackWorld(scenario, setup);
  const done: string[] = [];
  const run: Run = { assertions: [], steps: done, interventions: 0, contextCharacters: 0, toolCalls: 0, faults: 0, confirmedSwitches: world.confirmedSwitches };
  try {
    await world.boot();
    const before = await world.access();
    for (const step of steps) done.push(step.kind + ": " + await world.runStep(step));
    const evidence = await world.evidence(before);
    run.evidence = evidence;
    run.assertions = evaluateAssertions(scenario.assertions, {
      turns: [], handoffs: [], activeThreads: {}, threads: {}, sends: [], observations: {},
      activities: () => [],
      resolve: (value) => value,
      track: evidence,
    });
  } catch (failure) {
    run.error = failure instanceof Error ? failure.message : String(failure);
  } finally {
    const turns = world.turns();
    run.contextCharacters = contextSize(turns);
    run.toolCalls = turns.reduce((total, turn) => total + turn.calls.length, 0);
    run.faults = turns.filter((turn) => turn.crashed).length;
    run.interventions = world.interventions;
    await world.close();
  }
  return run;
}

export async function runTrackScenario(scenario: TrackScenario, chosen: Switches = {}): Promise<TrackResult> {
  const started = Date.now();
  const switches = withTrackSwitches(chosen);
  const fullAccess = scenario.bots.filter((bot) => bot.fullAccess).map((bot) => bot.key);
  const main = await play(scenario, { fullAccess, engine: scenario.engine, switches }, scenario.steps);
  const controls: TrackResult["controls"] = [];
  for (const control of scenario.controls) {
    const variant = await play(scenario, {
      fullAccess: [...fullAccess, ...control.fullAccess ?? []],
      engine: { ...scenario.engine, ...control.engine },
      switches,
    }, control.steps ?? scenario.steps);
    controls.push({ name: control.name, ...caught(control.mustFail, variant.assertions, variant.error), ...(variant.error ? { error: variant.error } : {}) });
  }
  let arms: TrackResult["arms"];
  if (scenario.track === 4 && main.evidence) {
    const send = scenario.steps.find((step) => step.kind === "send");
    const effect = scenario.assertions.find((assertion) => assertion.kind === "effectCount");
    if (!send || !effect) throw new Error(scenario.id + " needs a send step and an effectCount assertion to compare loops");
    const raw = await runRawLoop(send.text, scenario.engine[send.bot]!, effect.contains);
    arms = {
      harness: {
        completed: main.evidence.effects.filter((entry) => entry.text.includes(effect.contains)).length === 1,
        toolCalls: main.toolCalls,
        contextCharacters: main.contextCharacters,
      },
      raw: { completed: raw.completed, toolCalls: raw.toolCalls, contextCharacters: raw.contextCharacters },
    };
  }
  const drift = main.evidence ? effectDrift(scenario, main.evidence) : { duplicatedEffects: 0, lostEffects: 0 };
  return {
    id: scenario.id,
    track: scenario.track,
    title: scenario.title,
    behavior: scenario.behavior,
    ranWith: ranWith(scenario, switches),
    model: TRACK_MODEL,
    switches,
    confirmedSwitches: main.confirmedSwitches,
    toolCalls: main.toolCalls,
    contextCharacters: main.contextCharacters,
    ...(scenario.kind ? { kind: scenario.kind } : {}),
    pass: main.error === undefined && main.assertions.every((entry) => entry.pass) && controls.every((control) => control.caught),
    assertions: main.assertions,
    steps: main.steps,
    interventions: main.interventions,
    verdicts: main.evidence ? verdicts(scenario, main.evidence) : [],
    ...drift,
    faults: main.faults,
    ...(arms ? { arms } : {}),
    controls,
    durationMs: Date.now() - started,
    ...(main.error ? { error: main.error } : {}),
  };
}

export function writeTrackReport(outDir: string, results: TrackResult[], runId: string, chosen: Switches = {}): { json: string; markdown: string } {
  mkdirSync(outDir, { recursive: true });
  const summary = summarize(results);
  const json = join(outDir, runId + "-tracks.json");
  const markdown = join(outDir, runId + "-tracks.md");
  const switches = withTrackSwitches(chosen);
  const note = fixtureNote(switches);
  writeFileSync(json, JSON.stringify({ mode: "fixture", model: TRACK_MODEL, switches, note, tracks: summary, scenarios: results }, null, 2) + "\n");
  const lines = ["# Track eval report", "", note, ""];
  for (const [track, numbers] of Object.entries(summary)) lines.push("## Track " + track, "", "```json", JSON.stringify(numbers, null, 2), "```", "");
  for (const result of results) {
    lines.push("## " + (result.pass ? "PASS" : "FAIL") + " " + result.id, "", result.title, "", "Ran with " + result.ranWith + ". Says nothing about other settings.", "", "Pinned behavior: " + result.behavior, "");
    if (result.error) lines.push("Run error: " + result.error, "");
    for (const entry of result.assertions) lines.push("- " + (entry.pass ? "pass" : "FAIL") + " " + entry.assertion.kind + ": " + entry.detail);
    for (const control of result.controls) lines.push("- control \"" + control.name + "\": " + (control.caught ? "caught" : "NOT CAUGHT") + " (failed: " + (control.failed.join(", ") || "nothing") + ")" + (control.error ? " " + control.error : ""));
    lines.push("");
  }
  writeFileSync(markdown, lines.join("\n") + "\n");
  return { json, markdown };
}

export async function playTracks(scenarios: TrackScenario[], chosen: Switches = {}): Promise<TrackResult[]> {
  const results: TrackResult[] = [];
  for (const scenario of scenarios) {
    console.log("running " + scenario.id + " (track " + scenario.track + ")...");
    const result = await runTrackScenario(scenario, chosen);
    results.push(result);
    console.log("  " + (result.pass ? "PASS" : "FAIL") + " in " + Math.round(result.durationMs / 100) / 10 + "s, ran with " + result.ranWith);
    if (result.error !== undefined) console.log("    run error: " + result.error);
    for (const entry of result.assertions) if (!entry.pass) console.log("    assertion failed: " + entry.assertion.kind + " " + entry.detail.replaceAll("\n", " "));
    for (const control of result.controls) console.log("    control " + control.name + ": " + (control.caught ? "caught" : "NOT CAUGHT " + (control.error ?? control.failed.join(", "))));
  }
  return results;
}

export async function runTracks(scenarios: TrackScenario[], outDir: string, runId: string, chosen: Switches = {}): Promise<boolean> {
  const results = await playTracks(scenarios, chosen);
  console.log("track report: " + writeTrackReport(outDir, results, runId, chosen).json);
  return results.every((result) => result.pass);
}
