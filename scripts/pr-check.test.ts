import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { SERVER_CHECK_HEAP } from "./merge-gate.mjs";
import { GUARD_TESTS, directTests, mentionedPaths, mentioningTests, measuredFrom, withMeasured, duration, importDistances, importedPaths, isRootTest, moduleKeys, parseArgs, planTests, prVerdict, subprojectSteps, typecheckSteps } from "./pr-check.mjs";

const script = fileURLToPath(new URL("./pr-check.mjs", import.meta.url));
const temporaryDirectories: string[] = [];
afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const sources = new Map([
  ["server/store.ts", "export const store = 1;\n"],
  ["server/rooms.ts", "import { store } from \"./store.ts\";\nexport const rooms = store;\n"],
  ["server/index.ts", "import { rooms } from './rooms.js';\nexport default rooms;\n"],
  ["server/store.test.ts", "import { store } from \"./store.ts\";\n"],
  ["server/store.e2e.test.ts", "const started = true;\n"],
  ["server/rooms.test.ts", "vi.mock(\"./store\", () => ({}));\nimport { rooms } from \"./rooms.ts\";\n"],
  ["server/index.test.ts", "const app = await import(\"./index.ts\");\n"],
  ["src/view.test.ts", "import \"@/lib/view\";\n"],
  ["src/lib/view.ts", "export const view = 1;\n"],
  ["server/other.test.ts", "import { other } from \"./other.ts\";\n"],
]);
const tests = [...sources.keys()].filter(isRootTest);

describe("pr-check selection", () => {
  it("reads relative, alias, dynamic, side-effect and mock imports", () => {
    expect(importedPaths("server/rooms.test.ts", sources.get("server/rooms.test.ts")!)).toEqual(["server/store", "server/rooms.ts"]);
    expect(importedPaths("server/index.test.ts", sources.get("server/index.test.ts")!)).toEqual(["server/index.ts"]);
    expect(importedPaths("src/view.test.ts", sources.get("src/view.test.ts")!)).toEqual(["src/lib/view"]);
    expect(importedPaths("a.ts", "import { x } from \"vitest\";\nconst y = require('node:fs');\n")).toEqual([]);
    expect(moduleKeys("server/tools/index.ts")).toEqual(["server/tools/index.ts", "server/tools/index", "server/tools"]);
  });

  it("knows which files the root suite runs", () => {
    expect(isRootTest("server/a.test.ts")).toBe(true);
    expect(isRootTest("electron/a.test.mjs")).toBe(true);
    expect(isRootTest("electron/a.node-test.mjs")).toBe(false);
    expect(isRootTest("cloudflare/control-plane/src/a.test.ts")).toBe(false);
    expect(isRootTest("server/a.ts")).toBe(false);
  });

  it("gives its server typecheck the gate's heap, so a check the gate passes does not run out of memory here", () => {
    const steps = typecheckSteps([]);
    expect(steps.find((step) => step.name === "typecheck server")?.env).toEqual({ NODE_OPTIONS: SERVER_CHECK_HEAP });
    expect(steps.find((step) => step.name === "typecheck app")?.env).toBeUndefined();
  });

  it("measures how far each file is from a change through its importers", () => {
    const distances = importDistances(["server/store.ts"], sources);
    expect(Object.fromEntries(distances)).toEqual({
      "server/store.ts": 0,
      "server/rooms.ts": 1,
      "server/store.test.ts": 1,
      "server/rooms.test.ts": 1,
      "server/index.ts": 2,
      "server/index.test.ts": 3,
    });
  });

  it("picks the changed tests, the tests that import a changed file and the tests named after it", () => {
    const changed = ["server/store.ts"];
    expect(directTests(changed, tests, importDistances(changed, sources))).toEqual(["server/rooms.test.ts", "server/store.e2e.test.ts", "server/store.test.ts"]);
    const edited = ["server/other.test.ts", "src/lib/view.ts"];
    expect(directTests(edited, tests, importDistances(edited, sources))).toEqual(["server/other.test.ts", "src/view.test.ts"]);
  });

  it("follows a change to a data file to the tests that read it", () => {
    const data = new Map([["server/a.test.ts", "const pkg = new URL(\"../package.json\", import.meta.url);\n"]]);
    expect(directTests(["package.json"], ["server/a.test.ts"], importDistances(["package.json"], data))).toEqual(["server/a.test.ts"]);
  });

  it("finds the tests that name a changed document or its folder, to run them first after the direct ones", () => {
    const docs = new Map([
      ["scripts/docs.test.ts", "const folder = \"docs/verification\";\n"],
      ["server/a.test.ts", "export {};\n"],
    ]);
    const changed = ["docs/verification/README.md", "AGENTS.md", "server/a.ts"];
    expect(mentionedPaths(changed)).toEqual(["docs/verification/README.md", "docs/verification", "AGENTS.md", "server/a.ts"]);
    expect(mentioningTests(["docs/verification/README.md"], [...docs.keys()], docs)).toEqual(["scripts/docs.test.ts"]);
  });

  it("keeps the guard tests out of the selection, since they run as their own step", () => {
    expect(GUARD_TESTS).toEqual(["scripts/no-comments.test.ts", "scripts/brand-links.test.ts"]);
  });
});

describe("pr-check budget", () => {
  const weights = { "server/slow.e2e.test.ts": 200, "server/mid.test.ts": 30, "server/near.test.ts": 5 };

  it("always runs the direct tests and says when they alone are over budget", () => {
    const plan = planTests({ direct: ["server/slow.e2e.test.ts"], related: ["server/mid.test.ts"], weights, budget: 60, jobs: 2 });
    expect(plan.run).toEqual(["server/mid.test.ts", "server/slow.e2e.test.ts"]);
    expect(plan.overBudget).toBe(true);
    expect(plan.directSeconds).toBe(200);
    expect(plan.notRun).toEqual([]);
  });

  it("fills the budget with the closest related tests first and names what it leaves out", () => {
    const distances = new Map([["server/near.test.ts", 2], ["server/mid.test.ts", 2], ["server/far.test.ts", 5]]);
    const plan = planTests({ direct: ["server/a.test.ts"], related: ["server/far.test.ts", "server/mid.test.ts", "server/near.test.ts"], distances, weights, budget: 6, jobs: 1 });
    expect(plan.run).toEqual(["server/a.test.ts", "server/near.test.ts"]);
    expect(plan.notRun).toEqual(["server/mid.test.ts", "server/far.test.ts"]);
    expect(plan.overBudget).toBe(false);
  });

  it("runs every related test with --all and splits them into parts by recorded time", () => {
    const plan = planTests({ direct: [], related: ["server/slow.e2e.test.ts", "server/mid.test.ts", "server/near.test.ts"], weights, budget: 1, jobs: 2, all: true });
    expect(plan.notRun).toEqual([]);
    expect(plan.groups).toEqual([["server/slow.e2e.test.ts"], ["server/mid.test.ts", "server/near.test.ts"]]);
    expect(plan.seconds).toBe(200);
  });

  it("prefers the times measured on this machine over the recorded ones", () => {
    const report = JSON.stringify({ testResults: [
      { name: "/repo/server/slow.e2e.test.ts", startTime: 1000, endTime: 247_400 },
      { name: "/repo/server/quick.test.ts", startTime: 0, endTime: 120 },
    ] });
    const measured = measuredFrom([report, "not json"], "/repo", { "server/old.test.ts": 3 });
    expect(measured).toEqual({ "server/old.test.ts": 3, "server/slow.e2e.test.ts": 246.4, "server/quick.test.ts": 0.1 });
    expect(withMeasured(weights, measured)).toEqual({ ...weights, "server/old.test.ts": 3, "server/slow.e2e.test.ts": 246, "server/quick.test.ts": 1 });
    expect(withMeasured({}, {}, ["server/new.test.ts", "server/new.e2e.test.ts"])).toEqual({ "server/new.test.ts": 3 });
    expect(planTests({ direct: [], related: ["server/slow.e2e.test.ts", "server/quick.test.ts"], weights: withMeasured(weights, measured), budget: 90, jobs: 2 }).notRun).toEqual(["server/slow.e2e.test.ts"]);
  });

  it("plans nothing for nothing", () => {
    expect(planTests({ direct: [], related: [], weights, jobs: 2 })).toMatchObject({ run: [], groups: [], notRun: [], seconds: 0 });
  });
});

describe("pr-check verdict", () => {
  const ok = { name: "typecheck app", failing: [] };
  const broken = { name: "tests 1/2", failing: ["server/a.test.ts"] };

  it("passes plainly, says it is focused and how long it took", () => {
    expect(prVerdict([ok], { ms: 134_000 })).toEqual({ label: "PASS", failing: [], code: 0, line: "PR-CHECK: PASS (focused, 2m14s)" });
  });

  it("fails on any failing step and on a run where nothing ran", () => {
    expect(prVerdict([ok, broken], { ms: 62_000 })).toMatchObject({ label: "FAIL", code: 1, failing: ["server/a.test.ts"], line: "PR-CHECK: FAIL (focused, 1m02s)" });
    expect(prVerdict([], { ms: 1000 })).toMatchObject({ label: "FAIL", code: 1, line: "PR-CHECK: FAIL (focused, 1s; no step ran)" });
  });

  it("names its gaps and the related tests it left to the gate", () => {
    expect(prVerdict([ok], { ms: 45_000, gaps: ["origin/main not fetched (offline)"], notRun: 12 }).line)
      .toBe("PR-CHECK: PASS WITH GAPS (focused, 45s; gaps: origin/main not fetched (offline); 12 more related test files left to pnpm gate)");
    expect(prVerdict([ok], { ms: 45_000, notRun: 1 }).line).toBe("PR-CHECK: PASS (focused, 45s; 1 more related test file left to pnpm gate)");
  });

  it("writes durations as minutes and seconds", () => {
    expect([duration(0), duration(59_400), duration(60_000), duration(3_725_000)]).toEqual(["0s", "59s", "1m00s", "62m05s"]);
  });
});

describe("pr-check options and other test sets", () => {
  it("takes one base and its options", () => {
    expect(parseArgs([])).toEqual({ options: { base: "origin/main", budget: 90, jobs: 2, all: false, fetch: true, plan: false } });
    expect(parseArgs(["origin/release", "--budget", "120", "--jobs", "3", "--all", "--no-fetch", "--plan"])).toEqual({ options: { base: "origin/release", budget: 120, jobs: 3, all: true, fetch: false, plan: true } });
    expect(parseArgs(["--budget", "soon"]).error).toMatch(/--budget needs a whole number/);
    expect(parseArgs(["a", "b"]).error).toMatch(/one base at most/);
    expect(parseArgs(["--fast"]).error).toMatch(/unknown option --fast/);
  });

  it("runs the related tests of a changed folder outside the root suite in that folder", () => {
    const root = mkdtempSync(join(tmpdir(), "laterdog-pr-check-sub-"));
    temporaryDirectories.push(root);
    for (const file of ["cloudflare/control-plane/src/plan.ts", "cloudflare/composio-broker/src/worker.ts", "evals/runners/run.ts", "deploy/laterdog/cloudflare/src/index.ts"]) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), "export {};\n");
    }
    const steps = subprojectSteps(["cloudflare/control-plane/src/plan.ts", "cloudflare/composio-broker/src/worker.ts", "cloudflare/control-plane/src/gone.ts", "server/a.ts"], root);
    expect(steps.map((step) => [step.name, step.cwd, step.files])).toEqual([
      ["broker related", undefined, ["cloudflare/composio-broker/src/worker.ts"]],
      ["broker types", undefined, ["cloudflare/composio-broker/src/worker.ts"]],
      ["control-plane related", "cloudflare/control-plane", ["cloudflare/control-plane/src/plan.ts"]],
      ["control-plane types", "cloudflare/control-plane", ["cloudflare/control-plane/src/plan.ts"]],
    ]);
    expect(steps[0].command).toEqual(["pnpm", "exec", "vitest", "related", "--run", "--passWithNoTests", "--config", "cloudflare/composio-broker/vitest.config.ts", join(root, "cloudflare/composio-broker/src/worker.ts")]);
    expect(steps[1].command).toEqual(["pnpm", "broker:check", "--diagnostics"]);
    expect(steps[2].command).toEqual(["pnpm", "exec", "vitest", "related", "--run", "--passWithNoTests", join(root, "cloudflare/control-plane/src/plan.ts")]);
    expect(steps[3].command).toEqual(["pnpm", "run", "check", "--diagnostics"]);
    expect(subprojectSteps(["evals/runners/run.ts", "deploy/laterdog/cloudflare/src/index.ts"], root).map((step) => [step.name, step.cwd, step.command.join(" ")])).toEqual([
      ["evals types", undefined, "pnpm evals:check --diagnostics"],
      ["supervisor types", "deploy/laterdog/cloudflare", "pnpm run check --diagnostics"],
    ]);
  });

  it("answers a branch with no changes without running anything", () => {
    const directory = mkdtempSync(join(tmpdir(), "laterdog-pr-check-"));
    temporaryDirectories.push(directory);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: directory, encoding: "utf8" }).trim();
    git("init", "--quiet");
    git("config", "user.name", "Check fixture");
    git("config", "user.email", "check@example.invalid");
    git("config", "commit.gpgsign", "false");
    writeFileSync(join(directory, "README.md"), "later.dog\n");
    git("add", "README.md");
    git("commit", "--quiet", "-m", "base");
    const result = spawnSync(process.execPath, [script, "HEAD", "--no-fetch"], { cwd: directory, encoding: "utf8", timeout: 20_000, env: { ...process.env, LATERDOG_PR_CHECK_LOGS: join(directory, ".logs") } });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("does not replace pnpm gate");
    expect(result.stdout).toMatch(/^PR-CHECK: PASS \(focused, \d+s; nothing to check\)$/m);
  });
});
