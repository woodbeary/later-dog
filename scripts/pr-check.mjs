import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, resolve } from "node:path";
import { selectCiScope } from "./ci-scope.mjs";
import { BASE, SERVER_CHECK_HEAP, gateSteps, judgeStep, readReport, runStep } from "./merge-gate.mjs";
import { loadShardWeights, planShards } from "./testing/duration-sequencer.ts";
import { parseVitestJson } from "./testing/update-shard-weights.mjs";

export const GUARD_TESTS = ["scripts/no-comments.test.ts", "scripts/brand-links.test.ts"];
export const TEST_BUDGET_SECONDS = 90;
export const JOBS = 2;
export const UNMEASURED_SECONDS = 3;
const E2E = /\.e2e\.test\.[cm]?[jt]s$/;
export const CACHE_DIR = "node_modules/.cache/laterdog-pr-check";
export const DURATIONS_FILE = `${CACHE_DIR}/durations.json`;
export const CODE = /\.(?:[cm]?[jt]sx?)$/;
export const ROOT_TESTS = [/^(?:evals|server|src|shared|scripts)\/.+\.test\.ts$/, /^(?:electron|scripts)\/.+\.test\.mjs$/];
export const NODE_TESTS = /^electron\/[^/]+\.node-test\.mjs$/;
export const SUBPROJECTS = { broker: "cloudflare/composio-broker", "broker types": "cloudflare/composio-broker", "evals types": "evals" };
const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*|\bvi\.(?:doMock|mock)\s*\(\s*|\bnew URL\s*\(\s*)["'`]([^"'`\n]+)["'`]/g;
const USAGE = "usage: pnpm pr-check [<base>] [--budget <seconds>] [--jobs <n>] [--all] [--no-fetch] [--plan]";

export function typecheckSteps(refuse) {
  return [
    { name: "typecheck app", kind: "check", refuse, command: ["pnpm", "exec", "tsc", "-p", "tsconfig.json", "--incremental", "--tsBuildInfoFile", join(CACHE_DIR, "app.tsbuildinfo")] },
    { name: "typecheck server", kind: "check", refuse, env: { NODE_OPTIONS: SERVER_CHECK_HEAP }, command: ["pnpm", "exec", "tsc", "-p", "tsconfig.server.json", "--incremental", "--tsBuildInfoFile", join(CACHE_DIR, "server.tsbuildinfo")] },
  ];
}

export function parseArgs(argv) {
  const options = { base: BASE, budget: TEST_BUDGET_SECONDS, jobs: JOBS, all: false, fetch: true, plan: false };
  const positional = [];
  for (let index = 0; index < argv.length; index++) {
    const word = argv[index];
    if (word === "--all") options.all = true;
    else if (word === "--no-fetch") options.fetch = false;
    else if (word === "--plan") options.plan = true;
    else if (word === "--budget" || word === "--jobs") {
      const value = Number(argv[++index]);
      if (!Number.isInteger(value) || value < 1) return { error: `${word} needs a whole number of 1 or more` };
      options[word.slice(2)] = value;
    } else if (word.startsWith("--")) return { error: `unknown option ${word}; ${USAGE}` };
    else positional.push(word);
  }
  if (positional.length > 1) return { error: `one base at most, got ${positional.join(" ")}; ${USAGE}` };
  if (positional.length) options.base = positional[0];
  return { options };
}

export function isRootTest(file) {
  return ROOT_TESTS.some((pattern) => pattern.test(file));
}

export function importedPaths(file, text) {
  const paths = new Set();
  for (const match of text.matchAll(SPECIFIER)) {
    const specifier = match[1];
    if (specifier.startsWith(".")) paths.add(posix.join(posix.dirname(file), specifier));
    else if (specifier.startsWith("@/")) paths.add(posix.join("src", specifier.slice(2)));
  }
  return [...paths];
}

export function moduleKeys(path) {
  const bare = path.replace(CODE, "");
  return [...new Set([path, bare, bare.replace(/\/index$/, "")])];
}

export function importDistances(changed, sources) {
  const fileOf = new Map();
  for (const file of [...sources.keys(), ...changed]) for (const key of moduleKeys(file)) if (!fileOf.has(key)) fileOf.set(key, file);
  const importers = new Map();
  for (const [file, text] of sources) {
    for (const path of importedPaths(file, text)) {
      const target = moduleKeys(path).map((key) => fileOf.get(key)).find(Boolean);
      if (!target || target === file) continue;
      if (!importers.has(target)) importers.set(target, new Set());
      importers.get(target).add(file);
    }
  }
  const distances = new Map(changed.map((file) => [file, 0]));
  let frontier = [...changed];
  for (let distance = 1; frontier.length; distance++) {
    const next = [];
    for (const file of frontier) {
      for (const importer of importers.get(file) ?? []) {
        if (distances.has(importer)) continue;
        distances.set(importer, distance);
        next.push(importer);
      }
    }
    frontier = next;
  }
  return distances;
}

export function mentionedPaths(changed) {
  return [...new Set(changed.flatMap((file) => {
    const folder = posix.dirname(file);
    return CODE.test(file) || !folder.includes("/") ? [file] : [file, folder];
  }))];
}

export function directTests(changed, tests, distances) {
  const stems = changed.filter((file) => CODE.test(file)).map((file) => `${file.replace(CODE, "")}.`);
  return tests.filter((test) => (distances.get(test) ?? Infinity) <= 1 || stems.some((stem) => test.startsWith(stem))).sort();
}

export function mentioningTests(changed, tests, sources) {
  const mentions = mentionedPaths(changed);
  return tests.filter((test) => mentions.some((path) => sources.get(test)?.includes(path))).sort();
}

export function measuredFrom(reports, root, previous = {}) {
  const measured = { ...previous };
  for (const text of reports) {
    try {
      for (const [file, seconds] of parseVitestJson(text, root)) if (Number.isFinite(seconds) && seconds >= 0) measured[file] = Math.round(seconds * 10) / 10;
    } catch {
      continue;
    }
  }
  return measured;
}

export function withMeasured(recorded, measured, candidates = []) {
  const weights = { ...recorded, ...Object.fromEntries(Object.entries(measured).map(([file, seconds]) => [file, Math.max(1, Math.round(seconds))])) };
  for (const file of candidates) if (!Object.hasOwn(weights, file) && !E2E.test(file)) weights[file] = UNMEASURED_SECONDS;
  return weights;
}

function readJson(file, fallback) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

export function fileSeconds(file, weights) {
  return planShards([file], weights, 1).loads[0];
}

export function planTests({ direct, related = [], distances = new Map(), weights, budget = TEST_BUDGET_SECONDS, jobs = JOBS, all = false }) {
  const chosen = new Set(direct);
  const extra = [...new Set(related)].filter((file) => !chosen.has(file))
    .map((file) => ({ file, distance: distances.get(file) ?? Infinity, seconds: fileSeconds(file, weights) }))
    .sort((a, b) => a.distance - b.distance || a.seconds - b.seconds || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
  const loads = [...planShards(direct, weights, jobs).loads];
  const directSeconds = Math.max(0, ...loads);
  const notRun = [];
  for (const { file, seconds } of extra) {
    let target = 0;
    for (let job = 1; job < loads.length; job++) if (loads[job] < loads[target]) target = job;
    if (!all && loads[target] + seconds > budget) {
      notRun.push(file);
      continue;
    }
    loads[target] += seconds;
    chosen.add(file);
  }
  const run = [...chosen].sort();
  const { shardOf, loads: planned } = planShards(run, weights, jobs);
  const groups = Array.from({ length: jobs }, (_, job) => run.filter((_, index) => shardOf[index] === job)).filter((group) => group.length);
  return { run, groups, notRun, seconds: Math.round(Math.max(0, ...planned)), directSeconds: Math.round(directSeconds), overBudget: directSeconds > budget };
}

export function filesUnder(changed, dir) {
  return changed.filter((file) => file.startsWith(`${dir}/`));
}

export function duration(ms) {
  const seconds = Math.round(ms / 1000);
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, "0")}s`;
}

export function prVerdict(results, { gaps = [], notRun = 0, ms = 0, note = "" } = {}) {
  const failing = [...new Set(results.flatMap((result) => result.failing ?? []))];
  const label = failing.length || !results.length ? "FAIL" : gaps.length ? "PASS WITH GAPS" : "PASS";
  const details = [
    `focused, ${duration(ms)}`,
    ...(!results.length ? ["no step ran"] : []),
    ...(gaps.length ? [`gaps: ${gaps.join("; ")}`] : []),
    ...(notRun ? [`${notRun} more related test file${notRun === 1 ? "" : "s"} left to pnpm gate`] : []),
    ...(note ? [note] : []),
  ];
  return { label, failing, code: label === "FAIL" ? 1 : 0, line: `PR-CHECK: ${label} (${details.join("; ")})` };
}

export function subprojectSteps(changed, root) {
  const steps = [];
  for (const step of gateSteps()) {
    const dir = step.cwd ?? SUBPROJECTS[step.name];
    if (!dir) continue;
    const files = filesUnder(changed, dir).filter((file) => existsSync(join(root, file)));
    if (!files.length) continue;
    if (step.kind === "check") {
      steps.push({ ...step, files });
      continue;
    }
    const command = step.cwd
      ? ["pnpm", "exec", "vitest", "related", "--run", "--passWithNoTests", ...files.map((file) => join(root, file))]
      : [...step.command.slice(0, 3), "related", "--run", "--passWithNoTests", ...step.command.slice(4), ...files.map((file) => join(root, file))];
    steps.push({ ...step, name: `${step.name} related`, command, files });
  }
  return steps;
}

function git(root, ...args) {
  const out = spawnSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return { code: out.status ?? 1, text: (out.stdout ?? "").trim(), raw: out.stdout ?? "", error: (out.stderr ?? "").trim() };
}

function changedFiles(root, mergeBase) {
  const split = (raw) => raw.split("\0").filter(Boolean);
  const committed = split(git(root, "diff", "--name-only", "--no-renames", "-z", mergeBase, "--").raw);
  const untracked = split(git(root, "ls-files", "--others", "--exclude-standard", "-z").raw);
  return [...new Set([...committed, ...untracked])].sort();
}

function codeSources(root) {
  const listed = git(root, "ls-files", "--cached", "--others", "--exclude-standard", "-z").raw.split("\0").filter(Boolean);
  const sources = new Map();
  for (const file of listed) {
    if (!CODE.test(file) || !existsSync(join(root, file))) continue;
    sources.set(file, readFileSync(join(root, file), "utf8"));
  }
  return sources;
}

function judged(step, code, log, report, root) {
  if (step.kind === "vitest" && code === 0 && report && typeof report === "object" && report.numTotalTests === 0 && step.name.endsWith(" related")) {
    return { ...step, code, failed: false, failing: [], skippedNoBrowser: [], note: "no related tests" };
  }
  return judgeStep(step, code, log, report, root);
}

async function main() {
  const started = Date.now();
  const root = git(process.cwd(), "rev-parse", "--show-toplevel").text || process.cwd();
  if (Number(process.versions.node.split(".")[0]) < 24) {
    console.error(`pr-check: Node ${process.versions.node} is too old; later.dog needs Node 24 or newer`);
    process.exit(2);
  }
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.error) {
    console.error(`pr-check: ${parsed.error}`);
    process.exit(2);
  }
  const { options } = parsed;
  const gaps = [];
  const remote = /^origin\/(.+)$/.exec(options.base);
  if (options.fetch && remote) {
    const fetched = git(root, "fetch", "--quiet", "origin", remote[1]);
    if (fetched.code !== 0) gaps.push(`${options.base} not fetched (${fetched.error.split("\n")[0] || `exit ${fetched.code}`})`);
  }
  const mergeBase = git(root, "merge-base", options.base, "HEAD");
  if (mergeBase.code !== 0) {
    console.error(`pr-check: no merge base between ${options.base} and HEAD: ${mergeBase.error}`);
    process.exit(2);
  }
  const head = git(root, "rev-parse", "--short", "HEAD").text;
  const changed = changedFiles(root, mergeBase.text);
  const scope = selectCiScope(changed);
  const logs = resolve(process.env.LATERDOG_PR_CHECK_LOGS || join(tmpdir(), `laterdog-pr-check-${Date.now()}`));
  mkdirSync(logs, { recursive: true });
  mkdirSync(join(root, CACHE_DIR), { recursive: true });
  console.log(`pr-check: focused check of ${head} against ${options.base} (merge base ${mergeBase.text.slice(0, 8)}), working tree included; logs in ${logs}`);
  console.log(`It runs only what the diff touches and does not replace pnpm gate, the full check main requires.`);
  if (!changed.length) {
    const outcome = prVerdict([{ failing: [] }], { gaps, ms: Date.now() - started, note: "nothing to check" });
    console.log(`nothing changed against ${options.base}\n${outcome.line}`);
    process.exit(0);
  }
  console.log(`${changed.length} changed file${changed.length === 1 ? "" : "s"}${scope.runtime ? "" : " (documentation only: typecheck, lint and tests skipped)"}`);

  const results = [];
  let counter = 0;
  const run = async (step) => {
    const index = ++counter;
    const logFile = join(logs, `${String(index).padStart(2, "0")}-${step.name.replace(/[^a-z0-9]+/gi, "-")}.log`);
    const reportPath = logFile.replace(/\.log$/, ".json");
    rmSync(reportPath, { force: true });
    const stepStarted = Date.now();
    const code = await runStep(root, step, [], logFile, reportPath);
    const report = step.kind === "vitest" ? readReport(reportPath, stepStarted - 1000) : null;
    const result = { ...judged(step, code, readFileSync(logFile, "utf8"), report, root), reportPath };
    results.push(result);
    console.log(`${result.failed ? "FAIL" : "ok  "} ${step.name} in ${duration(Date.now() - stepStarted)}${result.note ? `  ${result.note.split("\n")[0]}` : ""}`);
    return result;
  };

  const gateStep = (name) => gateSteps().find((step) => step.name === name);
  const pending = [];
  if (!options.plan) pending.push(run({ name: "no-comments and brand-links", kind: "vitest", command: ["pnpm", "exec", "vitest", "run", ...GUARD_TESTS] }));
  let notRun = 0;
  if (scope.runtime) {
    const typecheck = gateStep("typecheck");
    const lint = gateStep("lint");
    if (!options.plan) {
      for (const step of typecheckSteps(typecheck.refuse)) pending.push(run(step));
      const lintable = changed.filter((file) => CODE.test(file) && existsSync(join(root, file)));
      if (lintable.length) pending.push(run({ name: `lint ${lintable.length} file${lintable.length === 1 ? "" : "s"}`, kind: "check", refuse: lint.refuse, command: ["pnpm", "exec", "oxlint", "--deny-warnings", "--format=json", ...lintable] }));
    }

    const listFile = join(logs, "related.json");
    const listed = await new Promise((done) => {
      const child = spawn("pnpm", ["exec", "vitest", "list", "--changed", mergeBase.text, "--filesOnly", `--json=${listFile}`], { cwd: root, env: { ...process.env, NO_COLOR: "1", CI: "1" }, stdio: "ignore" });
      child.once("error", () => done({ status: 127 }));
      child.once("close", (code) => done({ status: code }));
    });
    let related = null;
    try {
      related = JSON.parse(readFileSync(listFile, "utf8")).map((entry) => posix.relative(root, entry.file)).filter((file) => isRootTest(file));
    } catch {
      console.log(`vitest could not list the related tests (exit ${listed.status}; see ${listFile}); using the tests that reach a changed file through imports`);
    }
    const sources = codeSources(root);
    const distances = importDistances(changed, sources);
    const rootTests = [...sources.keys()].filter((file) => isRootTest(file) && !GUARD_TESTS.includes(file));
    const reachable = rootTests.filter((file) => distances.has(file));
    const direct = directTests(changed, rootTests, distances);
    const mentioning = mentioningTests(changed, rootTests, sources).filter((file) => !direct.includes(file));
    for (const file of mentioning) if (!((distances.get(file) ?? Infinity) <= 2)) distances.set(file, 2);
    related = [...new Set([...(related ?? reachable), ...mentioning])].filter((file) => !GUARD_TESTS.includes(file));
    const weights = withMeasured(loadShardWeights(root), readJson(join(root, DURATIONS_FILE), {}), [...direct, ...related]);
    const plan = planTests({ direct, related, distances, weights, budget: options.budget, jobs: options.jobs, all: options.all });
    notRun = plan.notRun.length;
    console.log(`tests: ${direct.length} test file${direct.length === 1 ? "" : "s"} for the changed files directly (~${plan.directSeconds}s by recorded or measured times), ${related.length} related through imports or config; running ${plan.run.length} in ${plan.groups.length} part${plan.groups.length === 1 ? "" : "s"}, ~${plan.seconds}s estimated${options.all ? " (--all)" : `, budget ${options.budget}s`}`);
    if (plan.overBudget) console.log(`over budget: the direct tests alone are estimated at ~${plan.directSeconds}s, over the ${options.budget}s budget; running them all anyway`);
    if (plan.notRun.length) console.log(`not run: ${plan.notRun.length} related test file${plan.notRun.length === 1 ? "" : "s"} over the ${options.budget}s budget (pnpm pr-check --all runs them; pnpm gate runs everything)`);
    for (const file of direct.slice(0, 15)) console.log(`  direct ${file}`);
    if (direct.length > 15) console.log(`  ... and ${direct.length - 15} more direct`);

    const nodeTests = directTests(changed, [...sources.keys()].filter((file) => NODE_TESTS.test(file)), distances);
    const electron = gateStep("electron");
    const steps = [
      ...plan.groups.map((files, index) => ({ name: `tests ${index + 1}/${plan.groups.length} (${files.length} file${files.length === 1 ? "" : "s"})`, kind: "vitest", command: ["pnpm", "exec", "vitest", "run", ...files] })),
      ...(nodeTests.length ? [{ name: `electron node tests (${nodeTests.length})`, kind: "check", expect: electron.expect, refuse: electron.refuse, command: ["node", "--test", "--test-timeout=60000", "--test-force-exit", ...nodeTests] }] : []),
    ];
    for (const step of subprojectSteps(changed, root)) {
      if (step.needs && !existsSync(join(root, step.needs))) gaps.push(`${step.name} not run: ${step.needs} is missing (${step.install ?? "pnpm install"} in ${step.cwd})`);
      else steps.push(step);
    }
    if (options.plan) {
      for (const step of steps) console.log(`plan: ${step.name}: ${step.command.join(" ")}`);
      console.log(`PR-CHECK: PLAN (focused; nothing run)`);
      process.exit(0);
    }
    pending.push(...steps.map(run));
  } else if (options.plan) {
    console.log(`PR-CHECK: PLAN (focused; documentation only, only no-comments and brand-links would run)`);
    process.exit(0);
  }
  await Promise.all(pending);
  const reports = results.filter((result) => result.kind === "vitest" && result.reportPath && existsSync(result.reportPath)).map((result) => readFileSync(result.reportPath, "utf8"));
  if (reports.length) writeFileSync(join(root, DURATIONS_FILE), `${JSON.stringify(measuredFrom(reports, root, readJson(join(root, DURATIONS_FILE), {})), null, 2)}\n`);
  const skipped = [...new Set(results.flatMap((result) => result.skippedNoBrowser ?? []))];
  if (skipped.length) {
    console.log(["Skipped without a browser (LATERDOG_UI_E2E=1 runs them):", ...skipped.map((name) => `  ${name}`)].join("\n"));
    gaps.push(`${skipped.length} interface test file${skipped.length === 1 ? "" : "s"} skipped without a browser`);
  }
  const outcome = prVerdict(results, { gaps, notRun, ms: Date.now() - started });
  writeFileSync(join(logs, "verdict.txt"), `${outcome.line}\n`);
  if (outcome.failing.length) console.log(["Failing:", ...outcome.failing.map((name) => `  ${name}`)].join("\n"));
  console.log(outcome.line);
  process.exit(outcome.code);
}

if (import.meta.main) {
  main().catch((error) => {
    console.error(`pr-check: ${error instanceof Error ? error.stack : String(error)}`);
    process.exit(1);
  });
}
