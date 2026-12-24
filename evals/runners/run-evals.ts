import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { scenarioSchema, type Scenario } from "../types.ts";
import { writeReport } from "../reports/write-report.ts";
import { loadTrackScenarios, runTracks } from "../tracks/run-tracks.ts";
import { runScorecard } from "../tracks/run-scorecard.ts";
import { parseArm, parseSwitches, type Switches } from "../tracks/switches.ts";
import { runScenario } from "./run-scenario.ts";

const SCENARIOS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "scenarios");
const DEFAULT_OUT = join(dirname(fileURLToPath(import.meta.url)), "..", "reports", "runs");

export function loadScenarios(): Scenario[] {
  return readdirSync(SCENARIOS_DIR)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => scenarioSchema.parse(JSON.parse(readFileSync(join(SCENARIOS_DIR, name), "utf8"))));
}

const USAGE = [
  "usage: pnpm eval [--scenario <id>]... [--track <1-5>]... [--out <dir>]",
  "       pnpm eval --switch <name=true|false> [--switch ...] [--track <1-5>]...   # tracks only, with those feature switches",
  "       pnpm eval --scorecard --arm <switches|baseline> --arm <switches|baseline>  # tracks only, both arms on one commit",
  "       pnpm eval --golden [--scenario <id>]... [--update-baseline]  # tier 2: replay + trace baselines",
  "       pnpm eval --live [--out <dir>]                                # tier 3: opt-in live-model smoke (needs LATERDOG_EVAL_LIVE=1)",
].join("\n");

function options(args: string[]) {
  return parseArgs({
    args: args.filter((arg) => arg !== "--"),
    strict: true,
    options: {
      scenario: { type: "string", multiple: true },
      track: { type: "string", multiple: true },
      switch: { type: "string", multiple: true },
      scorecard: { type: "boolean" },
      arm: { type: "string", multiple: true },
      out: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  }).values;
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  if (args.includes("--live") || args.includes("--golden")) {
    if (args.some((arg) => /^--(?:switch|scorecard|arm)(?:=|$)/.test(arg))) {
      console.error("--switch, --arm and --scorecard apply to the offline tracks only, not to --golden or --live");
      return 2;
    }
    if (args.includes("--live")) {
      const { runLiveMain } = await import("../live/run-live.ts");
      return runLiveMain(args.filter((arg) => arg !== "--live"));
    }
    const { runGoldenCli } = await import("../golden/run-golden-cli.ts");
    return runGoldenCli(args.filter((arg) => arg !== "--golden"));
  }
  let values: ReturnType<typeof options>;
  let switches: Switches;
  let arms: Switches[];
  try {
    values = options(args);
    switches = parseSwitches((values.switch ?? []).join(","));
    arms = (values.arm ?? []).map(parseArm);
    if (values.scorecard && arms.length !== 2) throw new Error("--scorecard compares exactly two arms: give --arm twice");
    if (values.scorecard && values.switch) throw new Error("--scorecard takes its switches from --arm, not --switch");
    if (!values.scorecard && arms.length > 0) throw new Error("--arm belongs to --scorecard");
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    console.error(USAGE);
    return 2;
  }
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  const wanted = new Set(values.scenario ?? []);
  const tracks = new Set((values.track ?? []).map(Number));
  const outDir = values.out ?? DEFAULT_OUT;
  const tracksOnly = Boolean(values.scorecard) || Object.keys(switches).length > 0;
  const all = loadScenarios();
  const allTracks = loadTrackScenarios();
  const available = new Set([...tracksOnly ? [] : all, ...allTracks].map((scenario) => scenario.id));
  const missing = [...wanted].filter((id) => !available.has(id));
  if (missing.length > 0) {
    console.error("unknown scenarios: " + missing.join(", ") + (tracksOnly ? " (with switches only the track scenarios run)" : ""));
    return 2;
  }
  const named = (scenario: { id: string }) => wanted.size === 0 || wanted.has(scenario.id);
  const selected = tracks.size === 0 && !tracksOnly ? all.filter(named) : [];
  const selectedTracks = allTracks.filter((scenario) => named(scenario) && (tracks.size === 0 || tracks.has(scenario.track)));
  if (selected.length === 0 && selectedTracks.length === 0) {
    console.error("no scenarios matched");
    return 2;
  }
  const stamp = new Date().toISOString().replaceAll(/[:.]/g, "-");
  if (values.scorecard) return runScorecard(selectedTracks, arms[0]!, arms[1]!, outDir, stamp);
  if (tracksOnly) console.log("the behavior scenarios take no switches, so only the tracks run");
  const results = [];
  for (const scenario of selected) {
    console.log("running " + scenario.id + " (" + scenario.world + ")...");
    const result = await runScenario(scenario);
    results.push(result);
    console.log("  " + (result.pass ? "PASS" : "FAIL") + " in " + Math.round(result.durationMs / 100) / 10 + "s");
    for (const assertion of result.assertions) {
      if (!assertion.pass) console.log("    assertion failed: " + assertion.assertion.kind + " — " + assertion.detail.replaceAll("\n", " "));
    }
    if (result.error !== undefined) console.log("    run error: " + result.error);
  }
  if (results.length > 0) console.log("report: " + writeReport(outDir, results, stamp).markdown);
  const tracksPass = selectedTracks.length === 0 || await runTracks(selectedTracks, outDir, stamp, switches);
  return tracksPass && results.every((result) => result.pass) ? 0 : 1;
}

if (import.meta.main) {
  process.exitCode = await main();
}
