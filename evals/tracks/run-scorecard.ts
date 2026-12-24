import { fileURLToPath } from "node:url";
import { playTracks } from "./run-tracks.ts";
import { buildScorecard, readCommit, scorecardMarkdown, writeScorecard, type ArmRun } from "./scorecard.ts";
import { armName, type Switches } from "./switches.ts";
import type { TrackScenario } from "./types.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

export async function runScorecard(scenarios: TrackScenario[], a: Switches, b: Switches, outDir: string, runId: string): Promise<number> {
  const commit = readCommit(ROOT);
  const runs: ArmRun[] = [];
  for (const [label, chosen] of [["A", a], ["B", b]] as const) {
    console.log("arm " + label + ": " + armName(chosen));
    runs.push({ label, chosen, results: await playTracks(scenarios, chosen) });
  }
  const after = readCommit(ROOT);
  if (after.sha !== commit.sha || after.dirty !== commit.dirty) {
    console.error("the checkout changed while the arms ran, so no scorecard was written");
    return 1;
  }
  const scorecard = buildScorecard(commit, runs[0]!, runs[1]!, new Date().toISOString());
  const written = writeScorecard(outDir, scorecard, runId);
  console.log("\n" + scorecardMarkdown(scorecard));
  console.log("scorecard: " + written.json);
  console.log("scorecard: " + written.markdown);
  return scorecard.rows.some((row) => row.didNotRun > 0) ? 1 : 0;
}
