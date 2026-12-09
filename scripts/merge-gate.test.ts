import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { RUST_CRATES } from "./native-toolchains.mjs";
import { baseCheck, NATIVE_STEP, NEEDS_BROWSER, NOT_THIS_RUN, PACKAGE_TYPES, SERVER_CHECK_HEAP, browserSkips, readReport, failingFiles, formatVerdict, gateSteps, judgeStep, notRunBefore, runStep, savedResults, selectSteps, unavailableFrom, verdict, vitestCounts, wrapperFrom } from "./merge-gate.mjs";

const script = fileURLToPath(new URL("./merge-gate.mjs", import.meta.url));
const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const HOW_RECORDED = "pnpm exec vitest run --reporter=default --reporter=json --outputFile.json=<file> on a scratch folder of four files: one passing test, one failing test, one test that throws after it finishes, and screen-ui.e2e.test.mjs whose only test is skipped unless LATERDOG_UI_E2E=1, as the interface tests are; the folder's absolute path was then replaced by <root>/scripts/testing";
const recorded = (name: string, root: string) => JSON.parse(readFileSync(new URL(`./testing/merge-gate-fixtures/${name}`, import.meta.url), "utf8").replaceAll("<root>", root));
const passing = " ✓ server/a.test.ts (3 tests) 20ms\n\n Test Files  1 passed (1)\n      Tests  3 passed (3)\n";
const failing = " FAIL  server/b.test.ts > b > breaks\nAssertionError\n FAIL  server/b.test.ts > b > breaks again\n FAIL  src/c.test.ts [ src/c.test.ts ]\n\n Test Files  2 failed | 4 passed (6)\n      Tests  2 failed | 9 passed (11)\n";
const shard = { name: "suite 1/16", kind: "vitest", command: [] };
const nativeOk = `native: toolchains rust 1.97.0 and go 1.27.4 match the image\nnative: cargo test deploy/laterdog/home-save: 6 passed, 0 failed, 0 ignored, exit 0\nnative: cargo 14 passed, 0 failed, 0 ignored in ${RUST_CRATES.length} crates\nnative: go 6 passed, 0 failed, 1 not run: TestActualKernelMount (this machine has no usable /dev/fuse)\nnative: folder tool 26 passed, 0 failed, 0 skipped in 2 files\n`;

describe("merge gate verdict", () => {
  it("runs every test set in the repository, in this order", () => {
    expect(gateSteps().map((step) => step.name)).toEqual(["typecheck", "evals types", "lint", "electron", "broker", "broker types", "packaged-server", ...Array.from({ length: 16 }, (_, index) => `suite ${index + 1}/16`), "edge", "edge types", "edge native", "control-plane", "control-plane types", "computers", "computers types", "supervisor types"]);
    const step = (name: string) => gateSteps().find((candidate) => candidate.name === name);
    expect(step("electron")).toMatchObject({ kind: "check", command: ["pnpm", "test:electron"] });
    expect(step("broker")).toMatchObject({ kind: "vitest", command: ["pnpm", "exec", "vitest", "run", "--config", "cloudflare/composio-broker/vitest.config.ts"] });
    expect(step("packaged-server")).toMatchObject({ kind: "check", command: ["pnpm", "test:packaged-server"] });
    for (const [name, cwd] of [["edge", "deploy/laterdog/home"], ["control-plane", "cloudflare/control-plane"], ["computers", "deploy/laterdog/computers"]]) {
      expect(step(name)).toMatchObject({ kind: "vitest", cwd, needs: `${cwd}/node_modules`, command: ["pnpm", "exec", "vitest", "run"] });
    }
    expect(step(NATIVE_STEP)).toMatchObject({ kind: "check", with: "edge", platform: "linux", toolchains: ["rust", "go"], command: ["node", "scripts/native-tests.mjs"] });
    expect(step("edge")).toMatchObject({ toolchains: ["rust"] });
    const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
    expect(step("evals types")).toMatchObject({ kind: "check", with: "typecheck", command: ["pnpm", "evals:check", "--diagnostics"] });
    expect(step("broker types")).toMatchObject({ kind: "check", with: "broker", command: ["pnpm", "broker:check", "--diagnostics"] });
    expect(pkg.scripts["evals:check"]).toContain("tsc -p evals/tsconfig.json");
    expect(pkg.scripts["broker:check"]).toContain("tsc -p cloudflare/composio-broker/tsconfig.json");
    for (const [name, cwd, parent] of [["edge types", "deploy/laterdog/home", "edge"], ["control-plane types", "cloudflare/control-plane", "control-plane"], ["computers types", "deploy/laterdog/computers", "computers"], ["supervisor types", "deploy/laterdog/cloudflare", undefined]]) {
      expect(step(name)).toMatchObject({ kind: "check", cwd, needs: `${cwd}/node_modules`, command: PACKAGE_TYPES });
      expect(step(name)?.with).toBe(parent);
      expect(step(name)?.install).toBe(parent ? step(parent)?.install : "pnpm install --ignore-workspace --frozen-lockfile");
      expect(JSON.parse(readFileSync(join(repoRoot, cwd!, "package.json"), "utf8")).scripts.check).toMatch(/\btsc\b/);
    }
    expect(pkg.scripts.test).toBe("vitest run && pnpm broker:test && pnpm test:electron && pnpm test:packaged-server");
  });

  it("names each failing test file once and reads the counts", () => {
    expect(failingFiles(failing)).toEqual(["server/b.test.ts", "src/c.test.ts"]);
    expect(failingFiles(passing)).toEqual([]);
    expect(vitestCounts(failing)).toEqual({ files: "2 failed | 4 passed (6)", tests: "2 failed | 9 passed (11)" });
    expect(vitestCounts("Segmentation fault")).toBeNull();
  });

  it("fails a suite part on its report, its unhandled errors or its summary, even when a wrapper swallowed the exit code", () => {
    const clean = recorded("stray.json", "/repo");
    const strayLog = readFileSync(new URL("./testing/merge-gate-fixtures/stray.log", import.meta.url), "utf8");
    expect(judgeStep(shard, 0, passing, clean, "/repo")).toMatchObject({ failed: false, failing: [] });
    expect(judgeStep(shard, 0, strayLog, clean, "/repo")).toMatchObject({ failed: true, failing: ["suite 1/16 (1 unhandled error)"] });
    expect(judgeStep(shard, 0, passing, recorded("fails.json", "/repo"), "/repo")).toMatchObject({ failed: true, failing: ["scripts/testing/fails.test.mjs"] });
    expect(judgeStep(shard, 0, passing, null)).toMatchObject({ failed: true, failing: ["suite 1/16 (no JSON report)"] });
    expect(judgeStep(shard, 0, passing, { ...clean, numTotalTests: 0, testResults: [] })).toMatchObject({ failed: true, failing: ["suite 1/16 (no tests ran)"] });
    expect(judgeStep(shard, 0, " Test Files  1 failed (1)\n      Tests  1 failed (1)\n", clean, "/repo")).toMatchObject({ failed: true, failing: ["suite 1/16 (its summary counts failed files)"] });
    expect(judgeStep(shard, 1, failing, clean, "/repo")).toMatchObject({ failed: true, failing: ["server/b.test.ts", "src/c.test.ts"] });
    expect(judgeStep(shard, 137, "killed", clean, "/repo")).toMatchObject({ failed: true, failing: ["suite 1/16 (no test summary; exit 137)"] });
  });

  it("fails a suite part with no test summary, or whose report is older than the step", () => {
    const clean = recorded("stray.json", "/repo");
    expect(judgeStep(shard, 0, "", clean, "/repo")).toMatchObject({ failed: true, failing: ["suite 1/16 (no test summary)"] });
    const dir = mkdtempSync(join(tmpdir(), "laterdog-gate-report-"));
    const file = join(dir, "old.json");
    writeFileSync(file, JSON.stringify(clean));
    utimesSync(file, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
    expect(readReport(file, Date.now() - 1000)).toBe(NOT_THIS_RUN);
    expect(judgeStep(shard, 0, passing, readReport(file, Date.now() - 1000))).toMatchObject({ failed: true, failing: ["suite 1/16 (its JSON report was not written by this run)"] });
    expect(readReport(file, 0)).toMatchObject({ numTotalTests: 2 });
    writeFileSync(file, "{ not json");
    expect(readReport(file, 0)).toBeNull();
    rmSync(dir, { recursive: true, force: true });
  });

  it("runs typecheck and lint as package.json does, but so that each prints how much it checked", () => {
    const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));
    expect(pkg.scripts.typecheck).toBe(`tsc -b && NODE_OPTIONS=${SERVER_CHECK_HEAP} tsc -p tsconfig.server.json`);
    expect(pkg.scripts.lint).toBe("oxlint --deny-warnings .");
    expect(gateSteps()[0].command).toEqual(["sh", "-c", `pnpm exec tsc -b --verbose --force && NODE_OPTIONS=${SERVER_CHECK_HEAP} pnpm exec tsc -p tsconfig.server.json --diagnostics`]);
    expect(gateSteps().find((step) => step.name === "lint")?.command).toEqual(["pnpm", "lint", "--format=json"]);
  });

  it("hands a step's own environment to its command", async () => {
    const dir = mkdtempSync(join(tmpdir(), "laterdog-gate-step-env-"));
    try {
      const logFile = join(dir, "step.log");
      const step = { name: "env", kind: "check", env: { LATERDOG_STEP_PROBE: "carried" }, command: [process.execPath, "-e", "process.stdout.write(process.env.LATERDOG_STEP_PROBE ?? 'missing')"] };
      expect(await runStep(dir, step, [], logFile, join(dir, "step.json"))).toBe(0);
      expect(readFileSync(logFile, "utf8")).toBe("carried");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("gives the server check the 4 GB of heap Node gives only machines with 16 GB or more, since it nearly fills the 2.2 GB default", () => {
    const heapMb = (nodeOptions: string) => Number(spawnSync(process.execPath, ["-p", "require('node:v8').getHeapStatistics().heap_size_limit"], {
      encoding: "utf8",
      env: { ...process.env, NODE_OPTIONS: nodeOptions },
    }).stdout) / 2 ** 20;
    expect(heapMb(SERVER_CHECK_HEAP)).toBeGreaterThanOrEqual(4096);
    expect(heapMb(SERVER_CHECK_HEAP)).toBeGreaterThanOrEqual(heapMb(""));
  });

  it("fails typecheck, lint and the node tests on what they print, and when they print nothing", () => {
    const step = (name: string) => gateSteps().find((candidate) => candidate.name === name)!;
    const typed = "2:21:26 AM - Building project '/repo/tsconfig.json'...\n\nFiles:              2573\nCheck time:       15.20s\n";
    const linted = (diagnostics: string) => `{ "diagnostics": [${diagnostics}],\n  "number_of_files": 3262,\n  "number_of_rules": 97 }`;
    expect(judgeStep(step("typecheck"), 0, typed)).toMatchObject({ failed: false });
    expect(judgeStep(step("typecheck"), 0, "")).toMatchObject({ failed: true });
    expect(judgeStep(step("typecheck"), 0, typed.replace(/Files:.*\n/, ""))).toMatchObject({ failed: true });
    expect(judgeStep(step("typecheck"), 0, `${typed}src/a.ts(1,1): error TS2322: no`)).toMatchObject({ failed: true, failing: ["typecheck (printed error TS2322)"] });
    expect(judgeStep(step("lint"), 0, linted("")) ).toMatchObject({ failed: false });
    expect(judgeStep(step("lint"), 0, "")).toMatchObject({ failed: true });
    expect(judgeStep(step("lint"), 0, linted(`{ "message": "no" }`))).toMatchObject({ failed: true });
    expect(judgeStep(step("lint"), 0, linted("").replace("3262", "0"))).toMatchObject({ failed: true });
    expect(judgeStep(step("electron"), 0, "ℹ tests 945\nℹ pass 942\nℹ fail 0\n")).toMatchObject({ failed: false });
    expect(judgeStep(step("electron"), 0, "ℹ tests 945\nℹ fail 1\n")).toMatchObject({ failed: true });
    expect(judgeStep(step("electron"), 0, "ℹ tests 0\nℹ fail 0\n")).toMatchObject({ failed: true });
    expect(judgeStep(step("electron"), 0, "")).toMatchObject({ failed: true });
    expect(judgeStep(step("packaged-server"), 0, "")).toMatchObject({ failed: true });
    expect(judgeStep(step("lint"), 1, linted(""))).toMatchObject({ failed: true, failing: ["lint"] });
  });

  it("passes a package's type check only when it checked files and printed no type error", () => {
    const step = (name: string) => gateSteps().find((candidate) => candidate.name === name)!;
    const checked = "Files:                         203\nCheck time:                  0.95s\n";
    for (const name of ["evals types", "broker types", "edge types", "control-plane types", "computers types", "supervisor types"]) {
      expect(judgeStep(step(name), 0, checked), name).toMatchObject({ failed: false });
      expect(judgeStep(step(name), 0, ""), name).toMatchObject({ failed: true });
      expect(judgeStep(step(name), 0, checked.replace("203", "0")), name).toMatchObject({ failed: true });
      expect(judgeStep(step(name), 0, `src/composio.ts(53,18): error TS2345: no\n${checked}`), name).toMatchObject({ failed: true, failing: [`${name} (printed error TS2345)`] });
      expect(judgeStep(step(name), 2, checked), name).toMatchObject({ failed: true });
    }
  });

  it("passes the native tools only when every crate, the Go module and both folder tool files ran, and shows their counts", () => {
    const step = gateSteps().find((candidate) => candidate.name === NATIVE_STEP)!;
    const passed = judgeStep(step, 0, nativeOk);
    expect(passed).toMatchObject({ failed: false, note: `cargo 14 passed, 0 failed, 0 ignored in ${RUST_CRATES.length} crates; go 6 passed, 0 failed, 1 not run: TestActualKernelMount (this machine has no usable /dev/fuse); folder tool 26 passed, 0 failed, 0 skipped in 2 files` });
    expect(judgeStep(step, 0, nativeOk.replace("0 skipped in 2 files", "26 skipped in 2 files").replace("26 passed", "0 passed"))).toMatchObject({ failed: true });
    expect(judgeStep(step, 0, nativeOk.replace("0 skipped in 2 files", "3 skipped in 2 files"))).toMatchObject({ failed: true });
    expect(judgeStep(step, 0, nativeOk.replace("in 2 files", "in 1 files"))).toMatchObject({ failed: true });
    expect(judgeStep(step, 0, nativeOk.replace(`in ${RUST_CRATES.length} crates`, `in ${RUST_CRATES.length - 1} crates`))).toMatchObject({ failed: true });
    expect(judgeStep(step, 0, nativeOk.replace("0 ignored in", "2 ignored in"))).toMatchObject({ failed: true });
    expect(judgeStep(step, 0, nativeOk.replace("go 6 passed", "go 0 passed"))).toMatchObject({ failed: true });
    expect(judgeStep(step, 0, nativeOk.replace(/native: toolchains.*\n/, ""))).toMatchObject({ failed: true });
    expect(judgeStep(step, 0, `${nativeOk}native: problem: go test skipped TestScoped (no reason)\n`)).toMatchObject({ failed: true, failing: ["edge native (printed native: problem: go test skipped TestScoped (no reason))"] });
    expect(judgeStep(step, 1, nativeOk)).toMatchObject({ failed: true });
    expect(judgeStep(step, 0, "")).toMatchObject({ failed: true });
  });

  it("runs the native tools only on Linux, and names the gap anywhere else instead of passing", () => {
    const step = gateSteps().find((candidate) => candidate.name === NATIVE_STEP)!;
    const none = new Set<string>();
    const exists = () => true;
    expect(notRunBefore(step, { platform: "linux", unavailable: none, exists })).toBeNull();
    const mac = notRunBefore(step, { platform: "darwin", unavailable: none, exists })!;
    expect(mac).toMatchObject({ notRun: true, failed: false, why: "needs Linux, this is macOS", note: "not run here: needs Linux, this is macOS" });
    const results = [judgeStep(shard, 0, passing, recorded("stray.json", "/repo"), "/repo"), mac];
    expect(verdict(results)).toMatchObject({ pass: false, label: "PASS WITH GAPS", gaps: ["test sets not run: edge native (needs Linux, this is macOS)"] });
    expect(savedResults(results, {}).results[1]).toMatchObject({ notRun: true, why: "needs Linux, this is macOS" });
    expect(notRunBefore(step, { platform: "linux", unavailable: new Set([NATIVE_STEP]), exists })).toMatchObject({ notRun: true, note: "not run here: LATERDOG_GATE_UNAVAILABLE names it" });
    expect(unavailableFrom(NATIVE_STEP, gateSteps()).names).toEqual(new Set([NATIVE_STEP]));
    expect(notRunBefore(gateSteps().find((candidate) => candidate.name === "edge")!, { platform: "darwin", unavailable: none, exists })).toBeNull();
  });

  it("selects the native tools with the home tests, so --only edge runs both", () => {
    expect(selectSteps(gateSteps(), ["--only", "edge"]).steps?.map((step) => step.name)).toEqual(["edge", "edge types", NATIVE_STEP]);
    expect(selectSteps(gateSteps(), ["--only", NATIVE_STEP]).steps?.map((step) => step.name)).toEqual([NATIVE_STEP]);
  });

  it("passes only when every step passed and at least one ran", () => {
    const clean = recorded("stray.json", "/repo");
    expect(verdict([])).toEqual({ pass: false, label: "FAIL", failing: [], skippedNoBrowser: [], notRun: [], gaps: [] });
    expect(verdict([judgeStep(shard, 0, passing, clean)], { partial: true })).toMatchObject({ pass: false, label: "PARTIAL" });
    expect(verdict([judgeStep(shard, 0, passing, clean)])).toEqual({ pass: true, label: "PASS", failing: [], skippedNoBrowser: [], notRun: [], gaps: [] });
    const report = formatVerdict([judgeStep(shard, 0, passing, clean), judgeStep({ ...shard, name: "suite 2/16" }, 1, failing, clean)]);
    expect(report).toContain("VERDICT: FAIL");
    expect(report.split("Failing:\n")[1]).toBe("  server/b.test.ts\n  src/c.test.ts");
  });

  it(`fails a run whose interface tests skipped, unless the machine has no browser on purpose, judged from a vitest report recorded with ${HOW_RECORDED}`, () => {
    const report = recorded("skip.json", "/repo");
    expect(browserSkips(report, "/repo")).toEqual(["scripts/testing/screen-ui.e2e.test.mjs"]);
    expect(browserSkips(recorded("fails.json", "/repo"), "/repo")).toEqual([]);
    expect(browserSkips(null)).toEqual([]);
    const results = [judgeStep(shard, 0, passing, report, "/repo")];
    expect(results[0]).toMatchObject({ failed: false, failing: [] });
    expect(verdict(results)).toMatchObject({ pass: false, label: "FAIL", skippedNoBrowser: ["scripts/testing/screen-ui.e2e.test.mjs"] });
    expect(formatVerdict(results)).toContain("Skipped without a browser: 1");
    expect(formatVerdict(results)).toContain("\n  scripts/testing/screen-ui.e2e.test.mjs\n");
    expect(verdict(results, { noBrowser: true })).toMatchObject({ pass: false, label: "PASS WITH GAPS", gaps: ["interface tests skipped: no browser (1 file)"] });
  });

  it("treats every interface test as needing the browser by its name, and every test that waits for the browser is named so", () => {
    const files = execFileSync("git", ["ls-files", "*.test.ts", "*.test.mjs"], { cwd: repoRoot, encoding: "utf8" }).split("\n").filter(Boolean);
    const waits = files.filter((file) => file !== "scripts/merge-gate.test.ts" && readFileSync(join(repoRoot, file), "utf8").includes("LATERDOG_UI_E2E"));
    expect(waits.length).toBeGreaterThan(0);
    expect(waits.filter((file) => !NEEDS_BROWSER.test(file))).toEqual([]);
    expect(files.filter((file) => NEEDS_BROWSER.test(file) && !waits.includes(file))).toEqual([]);
  });

  it("splits the wrapper command from its environment variable", () => {
    expect(wrapperFrom(undefined)).toEqual([]);
    expect(wrapperFrom("  queue.sh  --wait ")).toEqual(["queue.sh", "--wait"]);
  });
});

describe("merge gate exit code", () => {
  const dirs: string[] = [];
  afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

  interface Setup { failOn?: string; env?: Record<string, string>; deps?: string[]; before?: (repo: string, git: (cwd: string, ...args: string[]) => void, origin: string) => void }
  const gate = (args: string[], { failOn = "", env = {}, deps = ["deploy/laterdog/home", "cloudflare/control-plane", "deploy/laterdog/computers", "deploy/laterdog/cloudflare"], before }: Setup = {}) => {
    const dir = mkdtempSync(join(tmpdir(), "laterdog-gate-test-"));
    dirs.push(dir);
    const origin = join(dir, "origin.git");
    const repo = join(dir, "repo");
    const git = (cwd: string, ...gitArgs: string[]) => { spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...gitArgs], { cwd }); };
    git(dir, "init", "-q", "--bare", "-b", "main", origin);
    git(dir, "clone", "-q", origin, repo);
    writeFileSync(join(repo, ".gitignore"), "node_modules\n");
    git(repo, "add", ".gitignore");
    git(repo, "commit", "-q", "-m", "start");
    git(repo, "push", "-q", "origin", "HEAD:main");
    for (const dep of deps) mkdirSync(join(repo, dep, "node_modules"), { recursive: true });
    before?.(repo, git, origin);
    const fake = join(dir, "fake.mjs");
    writeFileSync(fake, `const require = (await import("node:module")).createRequire(import.meta.url);
const words = process.argv.slice(2).join(" ");
if (${JSON.stringify(failOn)} && words.includes(${JSON.stringify(failOn)})) { console.log(${JSON.stringify(failing)}); process.exit(1); }
if (words.includes("vitest") && process.env.FAKE_VITEST_SILENT) process.exit(0);
const out = process.argv.find((word) => word.startsWith("--outputFile.json="))?.slice("--outputFile.json=".length);
const skip = words.includes("--shard=2/16") && process.env.FAKE_NO_BROWSER;
if (out) require("node:fs").writeFileSync(out, (skip ? ${JSON.stringify(JSON.stringify(recorded("skip.json", "<cwd>")))} : ${JSON.stringify(JSON.stringify(recorded("stray.json", "<cwd>")))}).replaceAll("<cwd>", process.cwd()));
if (words.includes("tsc -b") && process.env.FAKE_TYPE_ERROR) console.log("src/a.ts(1,1): error TS2322: no");
if (words.includes("check --diagnostics") && process.cwd().endsWith(process.env.FAKE_PACKAGE_TYPE_ERROR || "\\0")) console.log("src/a.ts(1,1): error TS2322: no");
if (words.includes("native-tests")) { console.log(process.env.FAKE_NATIVE_SKIP ? ${JSON.stringify(nativeOk)}.replace("0 skipped", "26 skipped") : ${JSON.stringify(nativeOk)}); process.exit(0); }
console.log(words.includes("vitest") ? ${JSON.stringify(passing)} : words.includes("tsc -b") ? "Building project '/repo/tsconfig.json'...\\nFiles: 10" : words.includes("lint") ? '{ "diagnostics": [], "number_of_files": 10 }' : words.includes("test:electron") ? "ℹ tests 3\\nℹ fail 0" : words.includes("test:packaged-server") ? "packaged backup worker exported an encrypted archive ✓" : words.includes("check --diagnostics") ? "Files: 10" : "checked");
`);
    return spawnSync(process.execPath, [script, ...args], {
      cwd: repo, encoding: "utf8",
      env: { ...process.env, LATERDOG_GATE_NO_BROWSER: "", LATERDOG_GATE_WRAP: `${process.execPath} ${fake}`, LATERDOG_GATE_OFFLINE: "", LATERDOG_GATE_UNAVAILABLE: "", LATERDOG_GATE_PLATFORM: "linux", LATERDOG_GATE_LOGS: join(dir, "logs"), ...env },
    });
  };

  it("exits 0 with a PASS verdict only when the whole gate ran and passed", () => {
    const run = gate([]);
    expect(run.stdout).toMatch(/VERDICT: PASS {2}head \w+, origin\/main \w+\n/);
    expect(run.status).toBe(0);
  });

  it("calls any --only run PARTIAL and exits 3, naming what ran", () => {
    const run = gate(["--only", "typecheck,lint"]);
    expect(run.stdout).toMatch(/VERDICT: PARTIAL {2}head \w+, origin\/main \w+ \(ran only: typecheck, evals types, lint; a merge needs the whole gate\)/);
    expect(run.stdout).not.toContain("VERDICT: PASS");
    expect(run.status).toBe(3);
  });

  it("refuses an unknown or missing step name, or any other argument, before running anything", () => {
    for (const args of [["--only", "nosuchstep"], ["--only"], ["--only", "--x"], ["--only", "lint,nosuchstep"], ["--only", ","], ["--only=typecheck"], ["--fast"], ["--only", "lint", "--x"]]) {
      const run = gate(args);
      expect(run.stdout, args.join(" ")).not.toContain("VERDICT");
      expect(run.stderr, args.join(" ")).toContain("merge gate:");
      expect(run.status, args.join(" ")).toBe(2);
    }
  });

  it("exits 1 and lists the failing files when one suite part fails", () => {
    const run = gate([], { failOn: "--shard=3/16" });
    expect(run.stdout).toContain("VERDICT: FAIL");
    expect(run.stdout).toContain("Failing:\n  server/b.test.ts\n  src/c.test.ts");
    expect(run.status).toBe(1);
  });

  it("exits 1 when an interface test skipped for want of a browser, and 4 with its gap named when the machine has none on purpose", () => {
    const skipped = gate([], { env: { FAKE_NO_BROWSER: "1" } });
    expect(skipped.stdout).toMatch(/Skipped without a browser: 1 .*\n {2}scripts\/testing\/screen-ui\.e2e\.test\.mjs\n/);
    expect(skipped.status).toBe(1);
    const allowed = gate([], { env: { FAKE_NO_BROWSER: "1", LATERDOG_GATE_NO_BROWSER: "1" } });
    expect(allowed.stdout).toMatch(/VERDICT: PASS WITH GAPS {2}head \w+, origin\/main \w+; gaps: interface tests skipped: no browser \(1 file\)\n/);
    expect(allowed.status).toBe(4);
  });

  it("names the native tools as a gap on a Mac, and fails a run where the folder tool tests skipped", () => {
    const mac = gate([], { env: { LATERDOG_GATE_PLATFORM: "darwin" } });
    expect(mac.stdout).toContain("skip edge native  not run here: needs Linux, this is macOS");
    expect(mac.stdout).toMatch(/VERDICT: PASS WITH GAPS {2}head \w+, origin\/main \w+; gaps: test sets not run: edge native \(needs Linux, this is macOS\)\n/);
    expect(mac.status).toBe(4);
    const linux = gate(["--only", "edge"]);
    expect(linux.stdout).toContain("ok   edge native exit 0");
    expect(linux.stdout).toContain("folder tool 26 passed, 0 failed, 0 skipped in 2 files");
    const skipped = gate([], { env: { FAKE_NATIVE_SKIP: "1" } });
    expect(skipped.stdout).toContain("FAIL edge native exit 0");
    expect(skipped.stdout).toContain("VERDICT: FAIL");
    expect(skipped.status).toBe(1);
  });

  it("fails a typecheck that printed errors even when the wrapper reports success", () => {
    const run = gate(["--only", "typecheck"], { env: { FAKE_TYPE_ERROR: "1" } });
    expect(run.stdout).toContain("FAIL typecheck exit 0");
    expect(run.stdout).toContain("VERDICT: FAIL");
    expect(run.status).toBe(1);
  });

  it("fails a Worker package whose own type check prints an error, and runs that check in the package's folder", () => {
    const run = gate(["--only", "computers"], { env: { FAKE_PACKAGE_TYPE_ERROR: "deploy/laterdog/computers" } });
    expect(run.stdout).toContain("ok   computers exit 0");
    expect(run.stdout).toContain("FAIL computers types exit 0");
    expect(run.stdout).toContain("VERDICT: FAIL");
    expect(run.status).toBe(1);
    const elsewhere = gate(["--only", "edge types,supervisor types"], { env: { FAKE_PACKAGE_TYPE_ERROR: "deploy/laterdog/computers" } });
    expect(elsewhere.stdout).toContain("ok   edge types exit 0");
    expect(elsewhere.stdout).toContain("ok   supervisor types exit 0");
    expect(elsewhere.status).toBe(3);
  });

  it("fails a test set whose dependencies are missing, unless it is named as unavailable here, and then lists it on the verdict line", () => {
    const missing = gate([], { deps: ["deploy/laterdog/home", "cloudflare/control-plane", "deploy/laterdog/cloudflare"] });
    expect(missing.stdout).toContain("FAIL computers  deploy/laterdog/computers/node_modules is missing");
    expect(missing.stdout).toContain("run pnpm install --ignore-workspace --frozen-lockfile in deploy/laterdog/computers");
    expect(missing.stdout).toContain("Failing:\n  computers (deploy/laterdog/computers/node_modules is missing)\n  computers types (deploy/laterdog/computers/node_modules is missing)");
    expect(missing.status).toBe(1);
    const named = gate([], { deps: ["deploy/laterdog/home", "cloudflare/control-plane", "deploy/laterdog/cloudflare"], env: { LATERDOG_GATE_UNAVAILABLE: "computers,computers types" } });
    expect(named.stdout).toContain("skip computers  not run here");
    expect(named.stdout).toContain("skip computers types  not run here");
    expect(named.stdout).toMatch(/VERDICT: PASS WITH GAPS {2}head \w+, origin\/main \w+; gaps: test sets not run: computers, computers types\n/);
    expect(named.status).toBe(4);
    const present = gate([], { env: { LATERDOG_GATE_UNAVAILABLE: "computers" } });
    expect(present.stdout).toContain("ok   computers exit 0");
    expect(present.stdout).toContain("VERDICT: PASS WITH GAPS");
    expect(present.status).toBe(4);
    for (const name of ["suite 1/16", "nosuchstep"]) {
      const refused = gate([], { env: { LATERDOG_GATE_UNAVAILABLE: name } });
      expect(refused.stderr).toContain("LATERDOG_GATE_UNAVAILABLE names");
      expect(refused.status).toBe(2);
    }
  });

  it("fetches origin main first and fails when it moved past the branch", () => {
    const run = gate([], { before: (repo, git, origin) => {
      const other = join(repo, "..", "other");
      git(join(repo, ".."), "clone", "-q", origin, other);
      writeFileSync(join(other, "moved.txt"), "main moved\n");
      git(other, "add", ".");
      git(other, "commit", "-q", "-m", "main moved");
      git(other, "push", "-q", "origin", "HEAD:main");
    } });
    expect(run.stdout).toMatch(/FAIL origin\/main merged exit 1 .*is NOT merged in/);
    expect(run.status).toBe(1);
  });

  it("fails when the fetch fails, and says so when an offline run is allowed", () => {
    const breakOrigin: Setup["before"] = (repo, git) => git(repo, "remote", "set-url", "origin", join(repo, "..", "gone.git"));
    const failed = gate([], { before: breakOrigin });
    expect(failed.stdout).toContain("could not fetch origin main");
    expect(failed.status).toBe(1);
    const offline = gate([], { before: breakOrigin, env: { LATERDOG_GATE_OFFLINE: "1" } });
    expect(offline.stdout).toMatch(/VERDICT: PASS WITH GAPS {2}head [0-9a-f]+, origin\/main [0-9a-f]+; gaps: not fetched\n/);
    expect(offline.status).toBe(4);
  });

  it("fails when a tracked file differs from the commit or an untracked file is present, and ignores ignored ones", () => {
    const dirty = gate([], { before: (repo) => writeFileSync(join(repo, ".gitignore"), "changed\n") });
    expect(dirty.stdout).toContain("differ from the commit or are untracked: .gitignore");
    expect(dirty.status).toBe(1);
    const untracked = gate([], { before: (repo) => writeFileSync(join(repo, "extra.test.ts"), "") });
    expect(untracked.stdout).toContain("untracked: extra.test.ts");
    expect(untracked.status).toBe(1);
  });

  it("never reads a report an earlier run left in a shared logs folder", () => {
    const logs = join(mkdtempSync(join(tmpdir(), "laterdog-gate-logs-")), "shared");
    dirs.push(join(logs, ".."));
    const first = gate([], { env: { LATERDOG_GATE_LOGS: logs } });
    expect(first.status).toBe(0);
    const second = gate([], { env: { LATERDOG_GATE_LOGS: logs, FAKE_VITEST_SILENT: "1" } });
    expect(second.stdout).toContain("suite 1/16 (no JSON report; no test summary)");
    expect(second.stdout).toContain("VERDICT: FAIL");
    expect(second.status).toBe(1);
  });

  it("names every gap on the verdict line when several are allowed at once", () => {
    const run = gate([], { deps: ["deploy/laterdog/home", "cloudflare/control-plane"], env: { FAKE_NO_BROWSER: "1", LATERDOG_GATE_NO_BROWSER: "1", LATERDOG_GATE_OFFLINE: "1", LATERDOG_GATE_UNAVAILABLE: "computers,computers types,supervisor types" } });
    expect(run.stdout).toMatch(/VERDICT: PASS WITH GAPS {2}head \w+, origin\/main \w+; gaps: not fetched; interface tests skipped: no browser \(1 file\); test sets not run: computers, computers types, supervisor types\n/);
    expect(run.status).toBe(4);
  });

  it("prints the head and origin/main commits on the verdict line", () => {
    expect(gate([]).stdout).toMatch(/VERDICT: PASS {2}head [0-9a-f]{7,}, origin\/main [0-9a-f]{7,}\n/);
  });
});

describe("merge gate commits", () => {
  it("records the full commit ids of the head and origin/main, so a merge can prove the exact head", () => {
    const root = mkdtempSync(join(tmpdir(), "laterdog-gate-ids-"));
    try {
      const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
      git("init", "-q", "-b", "main");
      git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "one");
      git("update-ref", "refs/remotes/origin/main", "HEAD");
      const checked = baseCheck(root, { offline: true });
      expect(checked.code).toBe(0);
      expect(checked.commits.head).toBe(git("rev-parse", "HEAD"));
      expect(checked.commits.base).toMatch(/^[0-9a-f]{40}$/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
