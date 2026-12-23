#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

export const DEFAULT_DAYS = [7, 30];
const USAGE = "node scripts/clock-ahead.mjs [--days 7,30] [--seed N] [test files or vitest options]";

export function clockAheadPlan(argv, seedNow = () => Date.now() % 100_000) {
  let days = DEFAULT_DAYS;
  let seed;
  const rest = [];
  for (let at = 0; at < argv.length; at += 1) {
    if (argv[at] === "--days") {
      days = String(argv[++at] ?? "").split(",").map(Number);
      if (!days.length || days.some((day) => !Number.isFinite(day) || day === 0)) return { error: `--days takes numbers of days other than 0; ${USAGE}` };
    } else if (argv[at] === "--seed") {
      seed = Number(argv[++at]);
      if (!Number.isInteger(seed)) return { error: `--seed takes a whole number; ${USAGE}` };
    } else rest.push(argv[at]);
  }
  seed ??= seedNow();
  return {
    seed,
    runs: days.map((day) => ({ days: day, args: ["run", "--sequence.shuffle.files", `--sequence.seed=${seed}`, ...rest] })),
  };
}

export function clockAheadSummary(results, seed) {
  const failed = results.filter((result) => result.code !== 0);
  const names = (list) => list.map((result) => `+${result.days} days`).join(", ");
  return failed.length
    ? `CLOCK-AHEAD: FAIL ${names(failed)} (seed ${seed})`
    : `CLOCK-AHEAD: PASS ${names(results)} (seed ${seed})`;
}

function main(argv) {
  const plan = clockAheadPlan(argv);
  if (plan.error) {
    console.error(plan.error);
    return 2;
  }
  const root = fileURLToPath(new URL("..", import.meta.url));
  const vitest = fileURLToPath(new URL("../node_modules/vitest/vitest.mjs", import.meta.url));
  const results = plan.runs.map(({ days, args }) => {
    console.log(`clock-ahead: the clock is ${days} days ahead, file order shuffled with seed ${plan.seed}; file times are not shifted`);
    const run = spawnSync(process.execPath, [vitest, ...args], { cwd: root, stdio: "inherit", env: { ...process.env, LATERDOG_CLOCK_AHEAD_DAYS: String(days) } });
    return { days, code: run.status ?? 1 };
  });
  console.log(clockAheadSummary(results, plan.seed));
  return results.some((result) => result.code !== 0) ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exit(main(process.argv.slice(2)));
