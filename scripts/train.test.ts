import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { gitIn, judgeGate, land, mergeMessage, parseArgs, trainBranch, withTrailers } from "./train.mjs";

const head = "1".repeat(40);
const main = "2".repeat(40);
const gateResults = (label: string, over: Record<string, string> = {}) => ({ run: "f99ec0aa", target: "claude/train-x", branchHead: head, main, label, ...over });

describe("judging the gate before a merge", () => {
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

  it("says in the merge which gate run passed which head", () => {
    expect(mergeMessage([490, 491], gateResults("PASS"))).toBe("Merge #490, #491 (remote full gate f99ec0aa on 111111111 with main: VERDICT PASS)");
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
    expect(mergeMessage([490], gateResults("PASS"), [])).toBe(mergeMessage([490], gateResults("PASS")));
    expect(withTrailers("Merge #490 title")).toBe("Merge #490 title");
    expect(withTrailers("Merge #490 title", ["A: 1", "B-2: two"])).toBe("Merge #490 title\n\nA: 1\nB-2: two");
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

  it("puts one merge commit with the gated tree on main and fast-forwards dev and staging to it", async () => {
    const { origin, work, first, trainHead, run } = repositories();
    const lines: string[] = [];
    const { merge, moved } = await land({ git: gitIn(work), head: trainHead, main: first, message: "Merge #1", log: (line: string) => lines.push(line) });
    expect(run(origin, "rev-parse", "main")).toBe(merge);
    expect(run(origin, "rev-parse", `${merge}^1`, `${merge}^2`).split("\n")).toEqual([first, trainHead]);
    expect(run(origin, "rev-parse", `${merge}^{tree}`)).toBe(run(origin, "rev-parse", `${trainHead}^{tree}`));
    expect(moved).toEqual(["dev", "staging"]);
    expect(run(origin, "rev-parse", "dev")).toBe(merge);
    expect(run(origin, "rev-parse", "staging")).toBe(merge);
  });

  it("refuses when main moved after the gate, and leaves a branch with its own commits where it is", async () => {
    const { origin, work, first, trainHead, run, commit } = repositories();
    run(work, "checkout", "-q", "-b", "elsewhere", first);
    const moved = commit("three");
    run(work, "push", "-q", "origin", `${moved}:refs/heads/main`);
    await expect(land({ git: gitIn(work), head: trainHead, main: first, message: "Merge #1", log: () => {} })).rejects.toThrow();
    expect(run(origin, "rev-parse", "main")).toBe(moved);
    run(work, "push", "-q", "-f", "origin", `${first}:refs/heads/main`, `${moved}:refs/heads/staging`);
    const lines: string[] = [];
    const landed = await land({ git: gitIn(work), head: trainHead, main: first, message: "Merge #1", log: (line: string) => lines.push(line) });
    expect(landed.moved).toEqual(["dev"]);
    expect(run(origin, "rev-parse", "staging")).toBe(moved);
    expect(lines).toContain(`staging has commits main does not; it stays at ${moved}`);
  });

  it("lands a merge commit whose message ends with the trailers git reads back", async () => {
    const { origin, work, first, trainHead, run } = repositories();
    const trailers = ["Run-By: dog heloc", "Engine: codex 0.154"];
    const message = mergeMessage([1], gateResults("PASS"), trailers);
    const { merge } = await land({ git: gitIn(work), head: trainHead, main: first, message, log: () => {} });
    const landed = run(origin, "log", "-1", "--format=%B", merge);
    expect(landed).toBe(message);
    expect(landed.endsWith("\n\nRun-By: dog heloc\nEngine: codex 0.154")).toBe(true);
    expect(execFileSync("git", ["interpret-trailers", "--parse"], { input: `${landed}\n`, encoding: "utf8" }).trim().split("\n")).toEqual(trailers);
  });

  it("lands the message unchanged without trailers", async () => {
    const { origin, work, first, trainHead, run } = repositories();
    const message = mergeMessage([1], gateResults("PASS"));
    const { merge } = await land({ git: gitIn(work), head: trainHead, main: first, message, log: () => {} });
    expect(run(origin, "log", "-1", "--format=%B", merge)).toBe("Merge #1 (remote full gate f99ec0aa on 111111111 with main: VERDICT PASS)");
  });

  it("refuses a train that does not hold main", async () => {
    const { work, first, run, commit } = repositories();
    run(work, "checkout", "-q", "-b", "stale", first);
    const other = commit("four");
    run(work, "checkout", "-q", "-b", "older", `${first}`);
    await expect(land({ git: gitIn(work), head: first, main: other, message: "Merge #1", log: () => {} })).rejects.toThrow("does not hold origin/main");
  });
});
