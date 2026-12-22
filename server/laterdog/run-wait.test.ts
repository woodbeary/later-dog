import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PERSON_WROTE_TEXT, WROTE_BEFORE_START_TEXT, handleComputerRun, stoppedWaitText } from "./computer-run-route.ts";
import { ComputerRuns, WAIT_IN_ONE_CALL_MS, type RunBox, type RunOutcome } from "./computer-runs.ts";
import { ComputerJobs, type ComputerJobProbe } from "./computer-jobs.ts";
import { bindDiagnostics, flushDiagnostics, readDiagnostics } from "./diagnostics-journal.ts";
import { BAD_WAIT_TEXT, CLAUDE_QUIET_CALL_MINUTES, STILL_RUNNING_TAIL_CHARS, stillRunningTail, waitCapMs, waitWindowMs } from "./run-wait.ts";
import { isPoll, pollAnswer } from "../testing/poll-answer.ts";

const MINUTE = 60_000;

function job(endsAfterMs: number, onWrite: () => void = () => {}) {
  const root = mkdtempSync(join(tmpdir(), "run-wait-"));
  mkdirSync(join(root, "site"), { recursive: true });
  writeFileSync(join(root, "site/check.ts"), "export const check = 1;\n");
  const clock = { at: 1_000_000 };
  const endsAt = clock.at + endsAfterMs;
  const log = "x".repeat(12_000);
  const execs: string[] = [];
  const box: RunBox = {
    async exec(command) {
      execs.push(command);
      if (isPoll(command)) return { exitCode: 0, stdout: pollAnswer(command, clock.at >= endsAt ? 0 : null, log), stderr: "" };
      if (command.includes("nohup")) return { exitCode: 0, stdout: "started\n", stderr: "" };
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    async write() { onWrite(); },
    async read() { return Buffer.alloc(0); },
  };
  const runs = new ComputerRuns(join(root, "state"), { now: () => clock.at, sleep: async (ms) => { clock.at += ms; } });
  const computer = async () => ({ box });
  async function waitOut(extra: Record<string, unknown>, maxWaitMs?: number) {
    const texts: string[] = [];
    let body: Record<string, unknown> = { command: "pnpm gate", folder: join(root, "site"), ...extra };
    for (let call = 0; call < 50; call += 1) {
      const answer = await handleComputerRun({ botId: "dog", body, workingFolder: null, allowedRoots: [], home: root, ...(maxWaitMs ? { maxWaitMs } : {}) }, { runs, computer, now: () => clock.at });
      texts.push(answer.text ?? "");
      const still = /^Still running.*run_id ([0-9a-f]{8})/.exec(answer.text ?? "");
      if (!still) break;
      body = { run_id: still[1], ...extra };
    }
    return texts;
  }
  const once = (extra: Record<string, unknown>, request: { active?: () => boolean; interrupted?: () => boolean } = {}) =>
    handleComputerRun({ botId: "dog", body: { command: "pnpm gate", folder: join(root, "site"), ...extra }, workingFolder: null, allowedRoots: [], home: root, maxWaitMs: 60 * MINUTE, ...request }, { runs, computer, now: () => clock.at });
  return { waitOut, once, clock, execs, runs, computer, root };
}

describe("waiting for a computer job with one call", () => {
  it("waits for a long job in few calls, where the 4-minute window took 13", async () => {
    const polled = await job(50 * MINUTE).waitOut({});
    expect(polled).toHaveLength(13);
    const waited = await job(50 * MINUTE).waitOut({ wait_minutes: 60 }, waitCapMs("claudeAgent", 10));
    expect(waited).toHaveLength(2);
    expect(waited[1]).toMatch(/^Finished on your cloud computer with exit code 0/);
  });

  it("answers before the engine gives up on a call that says nothing", () => {
    for (const driver of ["claudeAgent", undefined]) {
      expect(waitWindowMs(60, waitCapMs(driver, 120))!).toBeLessThan(CLAUDE_QUIET_CALL_MINUTES * MINUTE);
    }
  });

  it("keeps a still-running answer short and gives the whole tail once the job ends", async () => {
    const texts = await job(10 * MINUTE).waitOut({});
    expect(texts[0]).toMatch(/^Still running/);
    expect(texts[0].length).toBeLessThan(STILL_RUNNING_TAIL_CHARS + 600);
    expect(texts.at(-1)!.length).toBeGreaterThan(12_000);
  });

  it("never waits longer than the engine lets a tool call last, and keeps the old window when no wait is asked", () => {
    expect(waitCapMs("claudeAgent", 10)).toBe(25 * MINUTE);
    expect(waitCapMs("codex", 10)).toBe(9 * MINUTE);
    expect(waitCapMs("codex", 3)).toBe(WAIT_IN_ONE_CALL_MS);
    expect(waitCapMs("piAgent", 30)).toBe(9 * MINUTE);
    expect(waitCapMs("piAgent", 5)).toBe(WAIT_IN_ONE_CALL_MS);
    expect(waitCapMs(undefined, 120)).toBe(25 * MINUTE);
    expect(waitWindowMs(undefined, 60 * MINUTE)).toBe(WAIT_IN_ONE_CALL_MS);
    expect(waitWindowMs(30, 60 * MINUTE)).toBe(30 * MINUTE);
    expect(waitWindowMs(60, 9 * MINUTE)).toBe(9 * MINUTE);
    expect(waitWindowMs(60)).toBe(WAIT_IN_ONE_CALL_MS);
    expect(waitWindowMs(null, 60 * MINUTE)).toBe(WAIT_IN_ONE_CALL_MS);
    for (const bad of [0, -5, 0.5, 1.5, 61, "10", Number.NaN, true]) expect(waitWindowMs(bad, 60 * MINUTE)).toBeNull();
  });

  it("ends a long wait within one poll of the person pressing Stop, and brings nothing back after it", async () => {
    const j = job(50 * MINUTE);
    const start = j.clock.at;
    const answer = await j.once({ wait_minutes: 60 }, { active: () => j.clock.at - start < 5 * MINUTE });
    expect(answer.status).toBe(409);
    expect(answer.error).toMatch(/^The wait ended because this turn was stopped\. The job had not finished \(run_id [0-9a-f]{8}\), and a Stop from the person stops it too\./);
    expect(answer.error).not.toMatch(/still running/);
    expect(answer.error).not.toMatch(/nothing was run/);
    expect(j.clock.at - start).toBeLessThanOrEqual(5 * MINUTE + 10_000);
    expect(j.execs.some((command) => command.includes("python3 -c"))).toBe(false);
  });

  it("says the files are in the folder when Stop lands while they are being brought back", async () => {
    const j = job(MINUTE);
    const answer = await j.once({ wait_minutes: 30 }, { active: () => !j.execs.some((command) => command.includes("python3 -c")) });
    expect(answer.status).toBe(409);
    expect(answer.error).toMatch(/^The wait ended because this turn was stopped\. The job finished with exit code 0 \(run_id [0-9a-f]{8}\) and its files were brought back to your folder/);
    expect(answer.error).not.toMatch(/not brought back/);
    const done: RunOutcome = { id: "abcd1234", state: "finished", exitCode: 0, output: "", broughtBack: ["out.txt"], skipped: [], sentFiles: 0, sentBytes: 0 };
    expect(stoppedWaitText(done)).toContain("its files were brought back to your folder (1 changed file)");
  });

  it("stops waiting early when the person writes, so the dog can answer and wait again with the run_id", async () => {
    const j = job(20 * MINUTE);
    const start = j.clock.at;
    const first = await j.once({ wait_minutes: 60 }, { active: () => true, interrupted: () => j.clock.at - start >= 3 * MINUTE });
    expect(first.status).toBe(200);
    expect(first.text!.startsWith(PERSON_WROTE_TEXT)).toBe(true);
    expect(PERSON_WROTE_TEXT).toMatch(/^A new message arrived while you waited, so this call stopped waiting early/);
    expect(first.text).toMatch(/Still running on your cloud computer \(run_id ([0-9a-f]{8})\)/);
    expect(j.clock.at - start).toBeLessThanOrEqual(3 * MINUTE + 10_000);
    const runId = /run_id ([0-9a-f]{8})/.exec(first.text!)![1];
    const second = await handleComputerRun({ botId: "dog", body: { run_id: runId, wait_minutes: 60 }, workingFolder: null, allowedRoots: [], maxWaitMs: 60 * MINUTE, active: () => true, interrupted: () => false }, { runs: j.runs, computer: j.computer, now: () => j.clock.at });
    expect(second.text).toMatch(/^Finished on your cloud computer with exit code 0/);
  });

  it("refuses a wait that is not a whole number of minutes from 1 to 60, in a plain sentence, before anything runs", async () => {
    const j = job(MINUTE);
    for (const bad of [0, -5, 0.5, "10"]) {
      const answer = await j.once({ wait_minutes: bad });
      expect(answer).toEqual({ status: 400, error: BAD_WAIT_TEXT });
    }
    expect(j.execs).toEqual([]);
  });

  it("keeps the first line that looks like an error when it shortens a running job's output, and says it was shortened", () => {
    const log = ["ERROR: step one failed", ...Array.from({ length: 200 }, (_, i) => `line ${i} is fine and long enough to fill the log`)].join("\n");
    const shown = stillRunningTail(log);
    expect(shown).toMatch(/^\(Output shortened to its last 2,000 characters while the job runs/);
    expect(shown).toContain("First line that looks like an error: ERROR: step one failed");
    expect(shown.endsWith(log.slice(-STILL_RUNNING_TAIL_CHARS))).toBe(true);
    expect(stillRunningTail("short and fine")).toBe("short and fine");
  });

  it("gives a 20-minute wait the whole 20 minutes through the route, never the old 4", async () => {
    const root = mkdtempSync(join(tmpdir(), "run-wait-window-"));
    mkdirSync(join(root, "site"), { recursive: true });
    const windows: number[] = [];
    const runs = { record: () => null, run: async (_box: unknown, input: { left: () => number }) => { windows.push(input.left()); return { id: "abcd1234", state: "finished", exitCode: 0, output: "ok", broughtBack: [], skipped: [], sentFiles: 0, sentBytes: 0 }; }, leftBehind: async () => [] } as unknown as ComputerRuns;
    const computer = async () => ({ box: {} as RunBox });
    const budgets: number[] = [];
    const answer = await handleComputerRun({ botId: "dog", body: { command: "pnpm gate", folder: join(root, "site"), wait_minutes: 20 }, workingFolder: null, allowedRoots: [], home: root, maxWaitMs: waitCapMs("claudeAgent", 10) },
      { runs, computer: async (_bot, options) => { budgets.push(options?.budgetMs ?? 0); return computer(); }, now: () => 5_000_000 });
    expect(answer.status).toBe(200);
    expect(windows).toEqual([20 * MINUTE]);
    expect(budgets).toEqual([20 * MINUTE]);
  });

  it("says a new message arrived and the command was not started when it comes while the folder is sent", async () => {
    let wrote = false;
    const j = job(MINUTE, () => { wrote = true; });
    const answer = await j.once({ wait_minutes: 30 }, { active: () => true, interrupted: () => wrote });
    expect(answer).toEqual({ status: 200, text: WROTE_BEFORE_START_TEXT });
    expect(answer.text).not.toMatch(/time ran out/);
    expect(answer.text).toMatch(/^A new message arrived while the folder was being sent, so the command was not started/);
    expect(j.execs.some((command) => command.includes("nohup"))).toBe(false);
  });

  it("does not take a line that reports zero errors or failures for an error", () => {
    const fine = ["Found 0 warnings and 0 errors.", "Tests  168 passed, 0 failed", "errors: 0", "No failures found."];
    const filler = Array.from({ length: 200 }, (_, i) => `line ${i} is fine and long enough to fill the log`);
    expect(stillRunningTail([...fine, ...filler].join("\n"))).not.toMatch(/First line that looks like an error/);
    expect(stillRunningTail([...fine, "Tests 3 failed | 0 errors", ...filler].join("\n"))).toContain("First line that looks like an error: Tests 3 failed | 0 errors");
  });

  it("still picks a real error that starts with a zero, and skips every line that only reports none", () => {
    const filler = Array.from({ length: 200 }, (_, i) => `line ${i} is fine and long enough to fill the log`);
    const first = (line: string) => /First line that looks like an error: (.*)/.exec(stillRunningTail([line, ...filler].join("\n")))?.[1] ?? null;
    const none = ["Found 0 warnings and 0 errors.", "Tests  168 passed, 0 failed", "errors: 0", "No failures found.", "0 errors, 0 warnings", "Errors: 0, Failures: 0", "failures=0", "zero errors", "no errors"];
    for (const line of none) expect(first(line), line).toBeNull();
    const real = ["Error: 0 is not a valid port", "error: 0 tests found", "failed: 0 files could be read", "0 passed, 3 failed", "error: exit code 0 expected", "Tests 3 failed | 0 errors", "FAILED (errors=0, failures=3)", "2 errors, 0 warnings", "Build failed with 0 warnings"];
    for (const line of real) expect(first(line), line).toBe(line);
  });
});

describe("a wait that ends early still leaves the job on its chat", () => {
  function tracked(endsAfterMs: number, onWrite: () => void = () => {}) {
    const j = job(endsAfterMs, onWrite);
    const jobs = new ComputerJobs(null, { now: () => j.clock.at });
    const call = (body: Record<string, unknown>, request: { active?: () => boolean; interrupted?: () => boolean } = {}) =>
      handleComputerRun({ botId: "dog", body, workingFolder: null, allowedRoots: [], home: j.root, threadId: "t1", maxWaitMs: 60 * MINUTE, ...request }, { runs: j.runs, jobs, computer: j.computer, now: () => j.clock.at });
    const start = (extra: Record<string, unknown>, request: { active?: () => boolean; interrupted?: () => boolean } = {}) =>
      call({ command: "pnpm gate", folder: join(j.root, "site"), ...extra }, request);
    const probe: ComputerJobProbe = {
      computer: async () => ({ state: "running", box: (await j.computer()).box }),
      exit: async (inner, running) => {
        const state = await j.runs.poll(inner, j.runs.record(running.botId, running.id)!);
        return state.done && state.exitCode !== null ? { exitCode: state.exitCode } : null;
      },
      liveness: async () => "alive",
      stop: async () => "gone",
    };
    return { ...j, jobs, call, start, probe };
  }
  const runIdOf = (text: string | undefined) => /run_id ([0-9a-f]{8})/.exec(text ?? "")![1];

  it("keeps a job on its chat when Stop ends the wait, and lets the ledger end it once it finishes", async () => {
    const t = tracked(50 * MINUTE);
    const begun = t.clock.at;
    const answer = await t.start({ wait_minutes: 60 }, { active: () => t.clock.at - begun < 5 * MINUTE });
    expect(answer.status).toBe(409);
    const runId = runIdOf(answer.error);
    expect(t.jobs.live("t1").map((running) => running.id)).toEqual([runId]);
    expect(await t.jobs.check(t.probe)).toEqual([]);
    t.clock.at = begun + 51 * MINUTE;
    expect(await t.jobs.check(t.probe)).toEqual([runId]);
    expect(t.jobs.count("t1")).toBe(0);
  });

  it("never puts back a job the person's Stop ended while the dog waited on its run_id", async () => {
    const t = tracked(50 * MINUTE);
    const runId = runIdOf((await t.start({})).text);
    const begun = t.clock.at;
    let pressed = false;
    const active = () => {
      if (t.clock.at - begun < 2 * MINUTE) return true;
      if (!pressed) {
        pressed = true;
        expect(t.jobs.quiet("t1").map((running) => running.id)).toEqual([runId]);
        t.jobs.ended(runId);
      }
      return false;
    };
    const answer = await t.call({ run_id: runId, wait_minutes: 60 }, { active });
    expect(pressed).toBe(true);
    expect(answer.status).toBe(409);
    expect(answer.error).not.toMatch(/still running/);
    expect(t.jobs.live("t1")).toEqual([]);
    expect(t.jobs.has(runId)).toBe(false);
  });

  it("writes the end of a job its own call saw finish to the diagnostics journal, with the exit code and run time", async () => {
    const journal = mkdtempSync(join(tmpdir(), "laterdog-run-journal-"));
    bindDiagnostics(journal);
    try {
      const t = tracked(MINUTE);
      const begun = t.clock.at;
      const answer = await t.start({ wait_minutes: 30 });
      expect(answer.status).toBe(200);
      const runId = runIdOf(answer.text);
      await flushDiagnostics(journal);
      const ends = await readDiagnostics(journal, { since: 0, limit: 10, kind: "job.finished" });
      expect(ends.map((entry) => entry.fields)).toEqual([{ id: runId, program: "pnpm", how: "finished", exitCode: 0, ms: t.clock.at - begun }]);
    } finally {
      bindDiagnostics(null);
      rmSync(journal, { recursive: true, force: true });
    }
  });

  it("ends the job when Stop lands only after it finished and its files came back", async () => {
    const t = tracked(MINUTE);
    const answer = await t.start({ wait_minutes: 30 }, { active: () => !t.execs.some((command) => command.includes("python3 -c")) });
    expect(answer.status).toBe(409);
    expect(answer.error).toMatch(/The job finished with exit code 0/);
    expect(t.jobs.count("t1")).toBe(0);
  });

  it("keeps a job on its chat through every wait a new message cuts short, until a call sees it finish", async () => {
    const t = tracked(20 * MINUTE);
    const begun = t.clock.at;
    const first = await t.start({ wait_minutes: 60 }, { active: () => true, interrupted: () => t.clock.at - begun >= 3 * MINUTE });
    expect(first.text!.startsWith(PERSON_WROTE_TEXT)).toBe(true);
    const runId = runIdOf(first.text);
    expect(t.jobs.live("t1").map((running) => running.id)).toEqual([runId]);
    const again = await t.call({ run_id: runId, wait_minutes: 60 }, { active: () => true, interrupted: () => true });
    expect(again.text!.startsWith(PERSON_WROTE_TEXT)).toBe(true);
    expect(t.jobs.live("t1").map((running) => running.id)).toEqual([runId]);
    const stoppedAgain = await t.call({ run_id: runId, wait_minutes: 60 }, { active: () => false });
    expect(stoppedAgain.status).toBe(409);
    expect(t.jobs.live("t1").map((running) => running.id)).toEqual([runId]);
    const last = await t.call({ run_id: runId, wait_minutes: 60 }, { active: () => true, interrupted: () => false });
    expect(last.text).toMatch(/^Finished on your cloud computer with exit code 0/);
    expect(t.jobs.count("t1")).toBe(0);
  });

  it("records nothing when a new message arrives before the command starts", async () => {
    let wrote = false;
    const t = tracked(MINUTE, () => { wrote = true; });
    const answer = await t.start({ wait_minutes: 30 }, { active: () => true, interrupted: () => wrote });
    expect(answer).toEqual({ status: 200, text: WROTE_BEFORE_START_TEXT });
    expect(t.jobs.count("t1")).toBe(0);
  });

  it("holds nothing back from the ledger when a wait for a running job is refused", async () => {
    const t = tracked(20 * MINUTE);
    const begun = t.clock.at;
    const first = await t.start({});
    const runId = runIdOf(first.text);
    expect(t.jobs.count("t1")).toBe(1);
    expect(await t.call({ run_id: runId, wait_minutes: 0 })).toEqual({ status: 400, error: BAD_WAIT_TEXT });
    t.clock.at = begun + 21 * MINUTE;
    expect(await t.jobs.check(t.probe)).toEqual([runId]);
  });
});
