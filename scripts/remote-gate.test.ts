import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { formatVerdict, gateSteps, savedResults, verdict } from "./merge-gate.mjs";
import { detachedJobStart, detachedJobState } from "../deploy/laterdog/computers/src/detached-jobs.ts";
import { DEFAULT_MACHINES, GATE_LINE, PATIENCE_MS, SETUP_EXITS, UI_TESTS_ON, WEIGHTS_TOOL, checkoutLines, client, combineResults, machineCost, machineUnits, parseRemoteArgs, partScript, planParts, releasePart, resultsFromVerdict, retryAfterMs, suiteSpread, suiteSpreadLines, waitForTicket } from "./remote-gate.mjs";

const scratch: string[] = [];
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const ok = (name: string, kind = "vitest") => ({ name, kind, code: 0, failed: false, failing: [], skippedNoBrowser: [], note: "" });
const base = (head = "abc1234", main = "def5678") => ({ ...ok("origin/main merged", "base"), note: `head ${head}; origin/main ${main} is merged in; the tree matches the commit` });
const commits = (head = "abc1234", main = "def5678") => ({ head, base: main, offline: false });

function partsFor(plan: ReturnType<typeof planParts>, change: (name: string) => Record<string, unknown> = () => ({})) {
  return plan.map((part) => ({ ...part, commits: commits(), results: [base(), ...part.names.map((name) => ({ ...ok(name), ...change(name) }))] }));
}

describe("remote merge gate", () => {
  it("deals every gate step to exactly one machine, one suite part to each of sixteen machines", () => {
    const steps = gateSteps();
    const plan = planParts(steps, 16);
    expect(plan).toHaveLength(16);
    expect(plan.flatMap((part) => part.names).sort()).toEqual(steps.map((step) => step.name).sort());
    for (const part of plan) expect(part.names.filter((name) => name.startsWith("suite "))).toHaveLength(1);
    const two = planParts(steps, 2);
    expect(two.flatMap((part) => part.names).sort()).toEqual(steps.map((step) => step.name).sort());
    expect(two.map((part) => part.names.filter((name) => name.startsWith("suite ")).length)).toEqual([8, 8]);
    expect(planParts(steps, 50)).toHaveLength(steps.filter((step) => !step.with).length);
    for (const machines of [1, 2, 16, 20]) {
      const home = planParts(steps, machines).filter((part) => part.names.includes("edge") || part.names.includes("edge native"));
      expect(home, `${machines} machines`).toHaveLength(1);
      expect(home[0].names).toEqual(expect.arrayContaining(["edge", "edge native"]));
    }
  });

  it("keeps a step that goes with another on its machine, and alone when the other is not in the run", () => {
    const steps = [{ name: "a" }, { name: "b", with: "a" }, { name: "c" }];
    expect(machineUnits(steps).map((unit) => unit.names)).toEqual([["a", "b"], ["c"]]);
    expect(machineUnits([{ name: "b", with: "a" }]).map((unit) => unit.names)).toEqual([["b"]]);
  });

  it("starts from pnpm gate --remote: the gate hands over to the remote run instead of waiting on itself", () => {
    const out = spawnSync(process.execPath, [fileURLToPath(new URL("./merge-gate.mjs", import.meta.url)), "--remote"], { encoding: "utf8", timeout: 20_000 });
    expect(out.status).toBe(2);
    expect(out.stderr).toMatch(/--remote needs a branch name/);
  });

  it("by default gives each suite part a machine of its own and the other checks the spare machines, none heavier than a suite part", () => {
    const plan = planParts(gateSteps(), DEFAULT_MACHINES);
    expect(plan).toHaveLength(DEFAULT_MACHINES);
    const suites = plan.filter((part) => part.names.some((name) => name.startsWith("suite ")));
    expect(suites).toHaveLength(16);
    for (const part of suites) expect(part.names).toHaveLength(1);
    const others = plan.filter((part) => !suites.includes(part));
    expect(others.flatMap((part) => part.names).sort()).toEqual(gateSteps().map((step) => step.name).filter((name) => !name.startsWith("suite ")).sort());
    for (const part of others) expect(part.seconds).toBeLessThanOrEqual(suites[0]!.seconds);
  });

  it("says how far apart the suite parts ran, and how to record the times once they are uneven", () => {
    const alone = (part: number, seconds: number) => ({ part, names: [`suite ${part}/16`], seconds });
    const even = [alone(1, 480), alone(2, 520), { part: 3, names: ["typecheck", "evals types"], seconds: 130 }];
    expect(suiteSpread(even)).toEqual({ fastest: 480, slowest: 520, uneven: false });
    expect(suiteSpreadLines(even, "/logs/run")).toEqual(["suite parts took 480 to 520 s each on a machine of their own; the slowest sets the gate's time"]);
    const uneven = [alone(1, 315), alone(2, 802)];
    expect(suiteSpreadLines(uneven, "/logs/run")).toEqual([
      "suite parts took 315 to 802 s each on a machine of their own; the slowest sets the gate's time",
      `the parts are uneven: record this run's test times with: node ${WEIGHTS_TOOL} --gate /logs/run`,
    ]);
    expect(existsSync(WEIGHTS_TOOL)).toBe(true);
    expect(suiteSpread([{ part: 1, names: ["suite 1/16", "edge"], seconds: 700 }, alone(2, 400)])).toBeNull();
  });

  it("reads the branch and the number of machines, and refuses anything else", () => {
    expect(parseRemoteArgs(["claude/x"]).options).toMatchObject({ target: "claude/x", machines: 20 });
    expect(parseRemoteArgs(["claude/x", "--machines", "4"]).options).toMatchObject({ machines: 4 });
    expect(parseRemoteArgs([]).error).toMatch(/needs a branch/);
    expect(parseRemoteArgs(["--machines", "4"]).error).toMatch(/needs a branch/);
    expect(parseRemoteArgs(["x", "--machines", "0"]).error).toMatch(/unknown or incomplete/);
    expect(parseRemoteArgs(["x", "--only", "lint"]).error).toMatch(/unknown or incomplete/);
  });

  it("passes only when every machine passed every step it was given, on the same commits", () => {
    const plan = planParts(gateSteps(), 16);
    const good = combineResults(partsFor(plan));
    expect(good.results.map((result) => result.name)).toEqual(["origin/main merged", ...gateSteps().map((step) => step.name)]);
    expect(good.commits).toEqual(commits());
    expect(verdict(good.results, { commits: good.commits }).label).toBe("PASS");
    expect(formatVerdict(good.results, { commits: good.commits }).split("\n").at(-1)).toBe("VERDICT: PASS  head abc1234, origin/main def5678");

    const broken = combineResults(partsFor(plan, (name) => (name === "suite 3/16" ? { failed: true, failing: ["server/x.test.ts"] } : {})));
    expect(verdict(broken.results).label).toBe("FAIL");
    expect(verdict(broken.results).failing).toEqual(["server/x.test.ts"]);

    const lost = partsFor(plan);
    lost[2] = { ...lost[2], results: undefined, commits: undefined, problem: "machine cmp_x stopped answering" } as never;
    const missing = combineResults(lost);
    expect(verdict(missing.results).label).toBe("FAIL");
    for (const name of plan[2].names) expect(verdict(missing.results).failing).toContain(`${name} (machine cmp_x stopped answering)`);
    expect(verdict(missing.results).failing).toContain("origin/main merged");

    const split = partsFor(plan);
    split[1] = { ...split[1], commits: commits("fff0000") };
    expect(combineResults(split).results[0]).toMatchObject({ failed: true });
    expect(combineResults(split).results[0].note).toMatch(/different commits/);

    const browserless = partsFor(plan, (name) => (name === "suite 5/16" ? { skippedNoBrowser: ["scripts/testing/a-ui.e2e.test.ts"] } : {}));
    expect(verdict(combineResults(browserless).results).label).toBe("FAIL");
    expect(verdict(combineResults(browserless).results, { noBrowser: true }).label).toBe("PASS WITH GAPS");
  });

  it("keeps what a machine saved: the gate's own results file round-trips into the combined verdict", () => {
    const results = [base(), { ...ok("lint", "check"), failed: true, failing: ["lint"] }];
    const saved = JSON.parse(JSON.stringify(savedResults(results, { partial: true, commits: commits() })));
    expect(saved.label).toBe("FAIL");
    const plan = [{ part: 1, names: gateSteps().map((step) => step.name), seconds: 0 }];
    const combined = combineResults([{ ...plan[0], ...saved }]);
    expect(verdict(combined.results).failing).toContain("lint");
  });

  it("reads a machine's verdict when the gate it ran keeps no results file, as on a branch from before the remote gate", () => {
    const shown = [
      base(),
      ok("typecheck", "check"),
      { ...ok("suite 3/16"), code: 1, failed: true, failing: ["server/a.test.ts", "server/b.test.ts"], skippedNoBrowser: ["scripts/testing/x-ui.e2e.test.ts"], note: "Test Files 2 failed | 9 passed (11); Tests 2 failed | 40 passed (42)" },
      { name: "edge", kind: "vitest", code: null, failed: true, failing: ["edge (deploy/laterdog/home/node_modules is missing)"], skippedNoBrowser: [], note: "deploy/laterdog/home/node_modules is missing" },
    ];
    const text = formatVerdict(shown, { commits: commits() });
    const read = resultsFromVerdict(text, ["typecheck", "suite 3/16", "edge"], { "03-suite-3-16.log": " FAIL  server/a.test.ts > x\n FAIL  server/b.test.ts > y\n" });
    expect(read.commits).toEqual(commits());
    expect(read.results.map((result) => [result.name, result.code, result.failed])).toEqual([["origin/main merged", 0, false], ["typecheck", 0, false], ["suite 3/16", 1, true], ["edge", null, true]]);
    expect(read.results[2].failing).toEqual(["server/a.test.ts", "server/b.test.ts"]);
    expect(read.results[2].skippedNoBrowser).toEqual(["scripts/testing/x-ui.e2e.test.ts"]);
    expect(read.results[3].failing).toEqual(["edge (deploy/laterdog/home/node_modules is missing)"]);
    const plan = planParts(gateSteps(), 16);
    const read3 = ["typecheck", "suite 3/16", "edge"];
    const parts = partsFor(plan).map((part) => {
      if (!part.names.includes("suite 3/16")) return { ...part, results: part.results.filter((result) => !["typecheck", "edge"].includes(result.name)) };
      const others = part.results.filter((result) => result.kind !== "base" && !read3.includes(result.name));
      return { ...part, ...read, names: [...read3, ...others.map((result) => result.name)], results: [...read.results, ...others] };
    });
    const joined = verdict(combineResults(parts).results);
    expect(joined.label).toBe("FAIL");
    expect(joined.failing).toEqual(["server/a.test.ts", "server/b.test.ts", "edge (deploy/laterdog/home/node_modules is missing)"]);
    expect(joined.skippedNoBrowser).toEqual(["scripts/testing/x-ui.e2e.test.ts"]);
  });

  it("reads the commits from a machine's partial verdict, so the joined verdict names the head and main it tested", () => {
    const text = formatVerdict([base(), ok("suite 1/16"), ok("edge")], { partial: true, commits: commits("e2279270", "051dc229") });
    expect(text.split("\n").at(-1)).toMatch(/^VERDICT: PARTIAL  head e2279270, origin\/main 051dc229 \(ran only/);
    const read = resultsFromVerdict(text, ["suite 1/16", "edge"]);
    expect(read.commits).toEqual(commits("e2279270", "051dc229"));
    const plan = planParts(gateSteps(), 16);
    const parts = partsFor(plan).map((part) => ({ ...part, commits: commits("e2279270", "051dc229") }));
    const joined = combineResults(parts);
    expect(formatVerdict(joined.results, { commits: joined.commits }).split("\n").at(-1)).toBe("VERDICT: PASS  head e2279270, origin/main 051dc229");
  });

  it("merges main the same way on every machine, so every part tests one commit", () => {
    const root = mkdtempSync(join(tmpdir(), "remote-gate-"));
    scratch.push(root);
    const origin = join(root, "origin");
    const sh = (cwd: string, command: string) => execFileSync("bash", ["-c", command], { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } }).trim();
    execFileSync("git", ["init", "-q", "-b", "main", origin]);
    writeFileSync(join(origin, "a"), "1\n");
    sh(origin, "git add a && git commit -qm one && git checkout -qb topic && echo 2 > b && git add b && git commit -qm two && git checkout -q main && echo 3 > c && git add c && git commit -qm three");
    const head = sh(origin, "git rev-parse topic");
    const main = sh(origin, "git rev-parse main");
    const merged = [1, 2].map((n) => {
      const machine = join(root, `machine-${n}`);
      execFileSync("mkdir", ["-p", machine]);
      const script = ["say() { echo \"$*\"; }", "started=$(date +%s)", ...checkoutLines({ repository: origin, head, main, mergedAt: 1_800_000_000 }), "git rev-parse HEAD"].join("\n");
      return sh(machine, script).split("\n").at(-1);
    });
    expect(merged[0]).toMatch(/^[0-9a-f]{40}$/);
    expect(merged[1]).toBe(merged[0]);
    expect(sh(join(root, "machine-1", "repo"), `git merge-base --is-ancestor ${main} ${merged[0]} && git merge-base --is-ancestor ${head} ${merged[0]} && echo both`)).toBe("both");
  });

  it("stops a part whose merge conflicts, naming the files", () => {
    const root = mkdtempSync(join(tmpdir(), "remote-gate-"));
    scratch.push(root);
    const origin = join(root, "origin");
    const sh = (cwd: string, command: string) => spawnSync("bash", ["-c", command], { cwd, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
    execFileSync("git", ["init", "-q", "-b", "main", origin]);
    sh(origin, "echo 1 > a && git add a && git commit -qm one && git checkout -qb topic && echo 2 > a && git commit -qam two && git checkout -q main && echo 3 > a && git commit -qam three");
    const head = sh(origin, "git rev-parse topic").stdout.trim();
    const main = sh(origin, "git rev-parse main").stdout.trim();
    const machine = join(root, "machine");
    execFileSync("mkdir", ["-p", machine]);
    const out = sh(machine, ["say() { echo \"$*\"; }", "started=$(date +%s)", ...checkoutLines({ repository: origin, head, main, mergedAt: 1_800_000_000 })].join("\n"));
    expect(out.status).toBe(26);
    expect(out.stdout).toMatch(/merge conflict with origin\/main:\na\n/);
  });

  it("runs the steps it was given with the browser tests on, or names the gap when told there is no browser", () => {
    const common = { repository: "https://example.invalid/r.git", head: "a".repeat(40), main: "b".repeat(40), mergedAt: 1, names: ["suite 1/16", "edge"], run: "0a1b2c3d", part: 1, unavailable: [] };
    const script = partScript({ ...common, noBrowser: false });
    expect(script).toContain(`${UI_TESTS_ON}=1`);
    expect(script).toContain('NODE_COMPILE_CACHE="$work/compile-cache"');
    expect(script).not.toContain("LATERDOG_GATE_NO_BROWSER");
    expect(script).toContain("setpriv --inh-caps=-all --ambient-caps=-all --bounding-set=-all -- env ");
    expect(script).toMatch(/--bounding-set=-all -- env .* node scripts\/merge-gate\.mjs --only 'suite 1\/16,edge'/);
    expect(script.indexOf("sudo -n chown 0:0 /")).toBeLessThan(script.indexOf("node scripts/merge-gate.mjs"));
    expect(script).toContain("(cd 'deploy/laterdog/home' && pnpm install --ignore-workspace --frozen-lockfile)");
    expect(script).not.toContain("deploy/laterdog/computers");
    expect(script).toContain("apt-get install -y -qq --no-install-recommends gcc libc6-dev");
    expect(script).not.toMatch(/install[^\n]* cargo/);
    expect(script).toContain("node scripts/native-toolchains.mjs install rust > ../logs/00-toolchains.log 2>&1 || { tail -20 ../logs/00-toolchains.log; exit 29; }");
    expect(script.indexOf("native-toolchains.mjs install")).toBeLessThan(script.indexOf(" -- env "));
    expect(script.indexOf("native-toolchains.mjs install")).toBeGreaterThan(script.indexOf("sudo -n apt-get install"));
    const native = partScript({ ...common, names: ["suite 1/16", "edge", "edge native"], noBrowser: false });
    expect(native).toContain("node scripts/native-toolchains.mjs install go rust >");
    expect(native).toMatch(/--only 'suite 1\/16,edge,edge native'/);
    expect(SETUP_EXITS[29]).toMatch(/toolchains/);
    const plain = partScript({ ...common, names: ["suite 1/16", "computers"], noBrowser: false });
    expect(plain).not.toContain("apt-get");
    expect(plain).not.toContain("native-toolchains");
    const without = partScript({ ...common, noBrowser: true });
    expect(without).toContain("LATERDOG_GATE_NO_BROWSER=1");
    expect(without).not.toContain(UI_TESTS_ON);
  });

  it("asks the computers service for machines on the gate line, never the home's", async () => {
    const seen: { url: string; headers: Record<string, string> }[] = [];
    const call = client({ base: "https://computers.invalid/v1", key: "ldc_test" }, (async (url: string, init: { headers: Record<string, string> }) => {
      seen.push({ url, headers: init.headers });
      return new Response(JSON.stringify({ ticket: { id: "tkt_x" } }), { status: 201 });
    }) as never);
    const answer = await call("POST", "/task-line/tickets", { body: { key: "k" } });
    expect(answer).toEqual({ status: 201, value: { ticket: { id: "tkt_x" } } });
    expect(seen[0].headers["laterdog-line"]).toBe(GATE_LINE);
    expect(seen[0].headers.authorization).toBe("Bearer ldc_test");
  });

  it.skipIf(!["linux", "darwin"].includes(process.platform))("runs a part detached on the machine, keeping its group, its output and its exit code", async () => {
    const home = mkdtempSync(join(tmpdir(), "detached-"));
    scratch.push(home);
    const env = { ...process.env, HOME: home };
    const start = detachedJobStart("00c0ffee", "echo out; exit 7");
    const shell = process.platform === "linux" ? start : start.replace("setsid nohup", "nohup");
    expect(execFileSync("bash", ["-c", shell], { env, encoding: "utf8" }).trim()).toBe("started");
    const logs = join(home, "runs/.logs");
    for (let i = 0; i < 100 && !existsSync(join(logs, "00c0ffee.exit")); i++) await new Promise((resolve) => setTimeout(resolve, 50));
    expect(readFileSync(join(logs, "00c0ffee.exit"), "utf8").trim()).toBe("7");
    expect(readFileSync(join(logs, "00c0ffee.log"), "utf8")).toBe("out\n");
    expect(readFileSync(join(logs, "00c0ffee.pgid"), "utf8")).toMatch(/^\d+$/);
    expect(execFileSync("bash", ["-c", detachedJobState("00c0ffee")], { env, encoding: "utf8" }).trim()).toBe("7");
  });

  it.skipIf(!["linux", "darwin"].includes(process.platform))("runs a part whose script ends in a heredoc as a terminal would", async () => {
    const home = mkdtempSync(join(tmpdir(), "detached-"));
    scratch.push(home);
    const env = { ...process.env, HOME: home };
    const start = detachedJobStart("00c0ffef", "cat <<'EOF'\nfrom a heredoc\nEOF");
    const shell = process.platform === "linux" ? start : start.replace("setsid nohup", "nohup");
    expect(execFileSync("bash", ["-c", shell], { env, encoding: "utf8" }).trim()).toBe("started");
    const logs = join(home, "runs/.logs");
    for (let i = 0; i < 100 && !existsSync(join(logs, "00c0ffef.exit")); i++) await new Promise((resolve) => setTimeout(resolve, 50));
    expect(readFileSync(join(logs, "00c0ffef.exit"), "utf8").trim()).toBe("0");
    expect(readFileSync(join(logs, "00c0ffef.log"), "utf8")).toBe("from a heredoc\n");
  });

  function standInLine(answers: Array<() => Response>) {
    let clock = 0;
    const slept: number[] = [];
    const asked: string[] = [];
    const fetcher = (async (url: string, init: { method: string }) => {
      asked.push(`${init.method} ${url.replace("https://computers.invalid/v1", "")}`);
      const next = answers.shift();
      if (!next) throw new Error("the stand-in line has no more answers");
      return next();
    }) as never;
    const sleep = async (ms: number) => { slept.push(ms); clock += ms; };
    const now = () => clock;
    const said: string[] = [];
    const call = client({ base: "https://computers.invalid/v1", key: "ldc_test" }, fetcher, { sleep, now });
    return { call, sleep, now, said, slept, asked, say: (line: string) => said.push(line) };
  }
  const json = (status: number, value: unknown, headers: Record<string, string> = {}) => () => new Response(JSON.stringify(value), { status, headers });
  const busy = (headers: Record<string, string> = {}) => json(429, { error: { code: "rate_limited", message: "Too many requests from this network. Wait a minute, then try again." } }, headers);
  const queued = json(201, { ticket: { id: "tkt_a", state: "queued", place: 3 } });
  const admitted = json(200, { ticket: { id: "tkt_a", state: "admitted", machine: { id: "cmp_m" } } });

  it("keeps its place in the line when a poll is refused twice, and goes on to its machine", async () => {
    const line = standInLine([queued, busy({ "retry-after": "7" }), busy(), admitted]);
    const part = { part: 2, thread: "gate:r:2" } as { part: number; thread: string; ticket?: string };
    const ticket = await waitForTicket(part, line);
    expect(ticket).toEqual({ id: "tkt_a", state: "admitted", machine: { id: "cmp_m" } });
    expect(part.ticket).toBe("tkt_a");
    expect(line.asked).toEqual(["POST /task-line/tickets", ...Array(3).fill("GET /task-line/tickets/tkt_a?wait=20")]);
    expect(line.slept.slice(0, 2)).toEqual([7000, 10_000]);
    expect(line.said).toContain("[part 2] the task line is busy, asking again in 7 s");
    expect(line.said).toContain("[part 2] the task line is busy, asking again in 10 s");
  });

  it("waits out a refused request for a ticket instead of failing the part", async () => {
    const line = standInLine([busy({ "retry-after": "60" }), busy(), admitted]);
    const ticket = await waitForTicket({ part: 1, thread: "gate:r:1" }, line);
    expect(ticket).toMatchObject({ state: "admitted" });
    expect(line.said[0]).toBe("[part 1] the task line is busy, asking again in 60 s");
  });

  it("calls a ticket the line no longer has lost, as before", async () => {
    const line = standInLine([queued, json(404, { error: { code: "not_found" } })]);
    expect(await waitForTicket({ part: 3, thread: "gate:r:3" }, line)).toEqual({ problem: "its ticket was lost: HTTP 404" });
  });

  it("gives up on a refused poll only once its patience runs out", async () => {
    const answers = [queued, ...Array(40).fill(busy())];
    const line = standInLine(answers);
    expect(await waitForTicket({ part: 4, thread: "gate:r:4" }, line)).toEqual({ problem: "its ticket was lost: HTTP 429" });
    expect(line.slept.reduce((sum, ms) => sum + ms, 0)).toBe(PATIENCE_MS);
  });

  it("reads Retry-After in seconds and otherwise waits a little longer each time", () => {
    expect(retryAfterMs("12", 1)).toBe(12_000);
    expect(retryAfterMs(null, 1)).toBe(5_000);
    expect(retryAfterMs(null, 3)).toBe(15_000);
    expect(retryAfterMs("soon", 2)).toBe(10_000);
  });

  it("gives a part's machine back as soon as the part ends, once", async () => {
    const calls: string[] = [];
    const call = async (method: string, path: string) => {
      calls.push(`${method} ${path}`);
      return { status: 200, value: {} };
    };
    const part = { ticket: "tkt_a", machine: "cmp_b" };
    await releasePart(part, call);
    await releasePart(part, call);
    expect(calls).toEqual(["DELETE /task-line/tickets/tkt_a", "POST /computers/cmp_b/sleep"]);
  });

  it("prices a machine by its memory and disk while up and its processors as used", () => {
    expect(machineCost({ seconds: 3600, cpuSeconds: 4 * 3600 })).toBe(0.401);
    expect(machineCost({ seconds: 3600, cpuSeconds: 0 })).toBe(0.113);
  });
});
