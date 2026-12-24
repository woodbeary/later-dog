import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { scenarioSchema, type Scenario } from "../types.ts";
import { writeReport } from "../reports/write-report.ts";
import { loadTrackScenarios, runTracks } from "../tracks/run-tracks.ts";
import { runScenario } from "./run-scenario.ts";

const SCENARIOS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "scenarios");
const DEFAULT_OUT = join(dirname(fileURLToPath(import.meta.url)), "..", "reports", "runs");

export function loadScenarios(): Scenario[] {
  return readdirSync(SCENARIOS_DIR)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => scenarioSchema.parse(JSON.parse(readFileSync(join(SCENARIOS_DIR, name), "utf8"))));
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    console.log("usage: pnpm eval [--scenario <id>]... [--track <1-5>]... [--out <dir>]");
    console.log("       pnpm eval --golden [--scenario <id>]... [--update-baseline]  # tier 2: replay + trace baselines");
    console.log("       pnpm eval --live [--out <dir>]                                # tier 3: opt-in live-model smoke (needs LATERDOG_EVAL_LIVE=1)");
    return 0;
  }
  if (args.includes("--live")) {
    const { runLiveMain } = await import("../live/run-live.ts");
    return runLiveMain(args.filter((arg) => arg !== "--live"));
  }
  if (args.includes("--golden")) {
    const { runGoldenCli } = await import("../golden/run-golden-cli.ts");
    return runGoldenCli(args.filter((arg) => arg !== "--golden"));
  }
  const wanted = new Set<string>();
  const tracks = new Set<number>();
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === "--scenario") wanted.add(args[index + 1] ?? "");
    if (args[index] === "--track") tracks.add(Number(args[index + 1]));
    if (args[index] === "--out") index += 1;
  }
  const outIndex = args.indexOf("--out");
  const outDir = outIndex === -1 ? DEFAULT_OUT : (args[outIndex + 1] ?? DEFAULT_OUT);
  const all = loadScenarios();
  const allTracks = loadTrackScenarios();
  const available = new Set([...all, ...allTracks].map((scenario) => scenario.id));
  const missing = [...wanted].filter((id) => !available.has(id));
  if (missing.length > 0) {
    console.error("unknown scenarios: " + missing.join(", "));
    return 2;
  }
  const named = (scenario: { id: string }) => wanted.size === 0 || wanted.has(scenario.id);
  const selected = tracks.size === 0 ? all.filter(named) : [];
  const selectedTracks = allTracks.filter((scenario) => named(scenario) && (tracks.size === 0 || tracks.has(scenario.track)));
  if (selected.length === 0 && selectedTracks.length === 0) {
    console.error("no scenarios matched");
    return 2;
  }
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
  const stamp = new Date().toISOString().replaceAll(/[:.]/g, "-");
  if (results.length > 0) console.log("report: " + writeReport(outDir, results, stamp).markdown);
  const tracksPass = selectedTracks.length === 0 || await runTracks(selectedTracks, outDir, stamp);
  return tracksPass && results.every((result) => result.pass) ? 0 : 1;
}

if (import.meta.main) {
  process.exitCode = await main();
}
