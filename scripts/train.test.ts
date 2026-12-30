import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { gitHub } from "./gate-status.mjs";
import { gitIn, gitSaid, judgeGate, judgeSecondLooks, land, parseArgs, trainBranch, withTrailers } from "./train.mjs";

const head = "1".repeat(40);
const main = "2".repeat(40);
const gateResults = (label: string, over: Record<string, string> = {}) => ({ run: "f99ec0aa", target: "claude/train-x", branchHead: head, main, label, ...over });

describe("judging the gate before a merge", () => {
  it("passes on what git itself said when a pull request does not merge", () => {
    expect(gitSaid({ stdout: "Auto-merging server/a.ts\nCONFLICT (content): Merge conflict in server/a.ts\n", stderr: "" })).toBe("Auto-merging server/a.ts; CONFLICT (content): Merge conflict in server/a.ts");
    expect(gitSaid({ stdout: "", stderr: "error: Your local changes to the following files would be overwritten by merge:\n\tserver/a.ts\nPlease commit your changes or stash them before you merge.\nAborting\n" })).toMatch(/^error: Your local changes .* overwritten by merge:; server\/a\.ts; Please commit/);
    expect(gitSaid(new Error("spawn git ENOENT\nmore"))).toBe("spawn git ENOENT");
  });

  it("merges on a PASS for the train's exact head with origin/main unmoved", () => {
    expect(judgeGate(gateResults("PASS"), { head, main })).toEqual({ ok: true });
  });

  it("refuses a PASS for another head", () => {
    expect(judgeGate(gateResults("PASS", { branchHead: "3".repeat(40) }), { head, main })).toEqual({ ok: false, why: [`the gate ran ${"3".repeat(40)}, not the train's head ${head}`] });
  });

  it("refuses a PASS once main has moved", () => {
    const moved = "4".repeat(40);
    expect(judgeGate(gateResults("PASS"), { head, main: moved })).toEqual({ ok: false, why: [`the gate ran with main at ${main}, but origin/main is now ${moved}`] });
  });

  it("refuses a partial run and a run with gaps", () => {
    expect(judgeGate(gateResults("PARTIAL"), { head, main }).why).toEqual(["the gate says PARTIAL, not PASS (a partial run never qualifies)"]);
    expect(judgeGate(gateResults("PASS WITH GAPS"), { head, main }).why).toEqual(["the gate says PASS WITH GAPS, not PASS (a gap qualifies only with a second run that covers it)"]);
  });

  it("names every check that failed, and refuses short commit ids", () => {
    const why = judgeGate(gateResults("FAIL", { branchHead: head.slice(0, 9), main: main.slice(0, 9) }), { head, main }).why;
    expect(why).toHaveLength(3);
    expect(judgeGate(null, { head, main }).why).toHaveLength(3);
  });

  it("reads pull request numbers and names the train branch by time and numbers", () => {
    expect(parseArgs(["490", "#491", "490"])).toEqual({ prs: [490, 491], trailers: [] });
    expect(typeof parseArgs([])).toBe("string");
    expect(typeof parseArgs(["main"])).toBe("string");
    expect(trainBranch([490, 491], new Date("2026-12-08T23:05:00Z"))).toBe("claude/train-20261208-2305-490-491");
  });

  it("reads repeated trailers in order beside the numbers", () => {
    expect(parseArgs(["--trailer", "Run-By: dog heloc", "490", "--trailer", "Engine: codex 0.154"])).toEqual({ prs: [490], trailers: ["Run-By: dog heloc", "Engine: codex 0.154"] });
  });

  it("refuses a line that is not a git trailer and names it", () => {
    for (const bad of ["Run By: dog", "Run-By:", "Run-By:   ", "no colon", "Run-By: one\ntwo"]) {
      const refused = parseArgs(["490", "--trailer", bad]);
      expect(typeof refused).toBe("string");
      expect(refused).toContain(JSON.stringify(bad));
    }
    expect(typeof parseArgs(["490", "--trailer"])).toBe("string");
  });

  it("leaves messages unchanged without trailers and appends them after one blank line", () => {
    expect(withTrailers("Merge #490 title")).toBe("Merge #490 title");
    expect(withTrailers("Merge #490 title", ["A: 1", "B-2: two"])).toBe("Merge #490 title\n\nA: 1\nB-2: two");
  });
});

describe("the second look before a train", () => {
  const looked = "3".repeat(40);
  const unlooked = "4".repeat(40);
  const api = (bySha: Record<string, { context: string; state: string; description?: string }[]>) => gitHub({
    token: "t",
    repository: "o/r",
    fetcher: (async (url: string) => new Response(JSON.stringify(bySha[url.split("/commits/")[1].split("/")[0]] ?? []))) as typeof fetch,
  });

  it("takes a head whose newest second-look status is success", async () => {
    const github = api({ [looked]: [{ context: "gate", state: "failure" }, { context: "second-look", state: "success" }, { context: "second-look", state: "failure" }] });
    expect(await judgeSecondLooks(github, [{ number: 5, headRefOid: looked }])).toEqual([]);
  });

  it("refuses every head without one, a gate pass included, and says how to record it", async () => {
    const github = api({ [looked]: [{ context: "second-look", state: "success" }], [unlooked]: [{ context: "gate", state: "success" }] });
    const why = await judgeSecondLooks(github, [{ number: 5, headRefOid: looked }, { number: 6, headRefOid: unlooked }]);
    expect(why).toHaveLength(1);
    expect(why[0]).toContain(`#6 needs a second look: ${unlooked.slice(0, 12)} carries no second-look status`);
    expect(why[0]).toContain(`statuses/${unlooked} -f state=success -f context=second-look`);
  });

  it("finds a pass that a hundred newer statuses pushed onto the next page", async () => {
    const all = [...Array.from({ length: 100 }, (_, n) => ({ context: `ci-${n}`, state: "success" })), { context: "second-look", state: "success" }];
    const github = gitHub({
      token: "t",
      repository: "o/r",
      fetcher: (async (url: string) => {
        const page = Number(new URL(url).searchParams.get("page") ?? 1);
        return new Response(JSON.stringify(all.slice((page - 1) * 100, page * 100)));
      }) as typeof fetch,
    });
    expect(await judgeSecondLooks(github, [{ number: 5, headRefOid: looked }])).toEqual([]);
  });

  it("refuses a head whose newest look showed a failure", async () => {
    const github = api({ [looked]: [{ context: "second-look", state: "failure", description: "crashes on reload" }, { context: "second-look", state: "success" }] });
    const why = await judgeSecondLooks(github, [{ number: 5, headRefOid: looked }]);
    expect(why[0]).toContain("second-look status is failure (crashes on reload)");
  });
});

describe("landing a gated train", () => {
  let scratch = "";
  afterEach(() => { if (scratch) rmSync(scratch, { recursive: true, force: true }); });

  function repositories() {
    scratch = mkdtempSync(join(tmpdir(), "laterdog-train-"));
    const origin = join(scratch, "origin.git");
    const work = join(scratch, "work");
    const run = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
    execFileSync("git", ["clone", "-q", origin, work]);
    const commit = (name: string) => {
      writeFileSync(join(work, name), name);
      run(work, "add", name);
      run(work, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", name);
      return run(work, "rev-parse", "HEAD");
    };
    const first = commit("one");
    run(work, "push", "-q", "origin", "HEAD:main", "HEAD:dev", "HEAD:staging");
    run(work, "checkout", "-q", "-b", "feature");
    commit("two");
    run(work, "checkout", "-q", "-b", "train", first);
    run(work, "-c", "user.name=t", "-c", "user.email=t@t", "merge", "-q", "--no-ff", "--no-edit", "feature");
    return { origin, work, first, trainHead: run(work, "rev-parse", "HEAD"), run, commit };
  }

  it("moves main to the gated commit itself and fast-forwards dev and staging to it", async () => {
    const { origin, work, first, trainHead, run } = repositories();
    const lines: string[] = [];
    const { merge, moved } = await land({ git: gitIn(work), head: trainHead, main: first, log: (line: string) => lines.push(line) });
    expect(merge).toBe(trainHead);
    expect(run(origin, "rev-parse", "main")).toBe(trainHead);
    expect(moved).toEqual(["dev", "staging"]);
    expect(run(origin, "rev-parse", "dev")).toBe(trainHead);
    expect(run(origin, "rev-parse", "staging")).toBe(trainHead);
    expect(lines).toContain(`main is ${trainHead}, the gated commit itself`);
  });

  it("refuses when main moved after the gate, and leaves a branch with its own commits where it is", async () => {
    const { origin, work, first, trainHead, run, commit } = repositories();
    run(work, "checkout", "-q", "-b", "elsewhere", first);
    const moved = commit("three");
    run(work, "push", "-q", "origin", `${moved}:refs/heads/main`);
    await expect(land({ git: gitIn(work), head: trainHead, main: first, log: () => {} })).rejects.toThrow();
    expect(run(origin, "rev-parse", "main")).toBe(moved);
    run(work, "push", "-q", "-f", "origin", `${first}:refs/heads/main`, `${moved}:refs/heads/staging`);
    const lines: string[] = [];
    const landed = await land({ git: gitIn(work), head: trainHead, main: first, log: (line: string) => lines.push(line) });
    expect(landed.moved).toEqual(["dev"]);
    expect(run(origin, "rev-parse", "staging")).toBe(moved);
    expect(lines).toContain(`staging has commits main does not; it stays at ${moved}`);
  });

  it("keeps the trailers of the train's own merges on main", async () => {
    const { origin, work, first, run } = repositories();
    run(work, "checkout", "-q", "-b", "trailed", first);
    run(work, "-c", "user.name=t", "-c", "user.email=t@t", "merge", "-q", "--no-ff", "-m", withTrailers("Merge #1 feature", ["Run-By: dog heloc"]), "feature");
    const head = run(work, "rev-parse", "HEAD");
    await land({ git: gitIn(work), head, main: first, log: () => {} });
    expect(run(origin, "log", "-1", "--format=%(trailers:only,unfold)", "main")).toBe("Run-By: dog heloc");
  });

  it("refuses a train that does not hold main", async () => {
    const { work, first, run, commit } = repositories();
    run(work, "checkout", "-q", "-b", "stale", first);
    const other = commit("four");
    run(work, "checkout", "-q", "-b", "older", `${first}`);
    await expect(land({ git: gitIn(work), head: first, main: other, log: () => {} })).rejects.toThrow("does not hold origin/main");
  });
});
