import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { bindDiagnostics, flushDiagnostics } from "./diagnostics-journal.ts";
import type { ComputerRuns, RunOutcome, RunRecord } from "./computer-runs.ts";
import { ComputerRuns as RealComputerRuns, WAIT_IN_ONE_CALL_MS, type RunBox } from "./computer-runs.ts";
import { COMPUTER_UNCHECKED_TEXT, ComputerJobs } from "./computer-jobs.ts";
import { ATTACHMENTS_NOT_A_FOLDER, STILL_STARTING_TEXT, WINDOW_ENDED_TEXT, allowedFolder, handleComputerRun, outcomeText, stoppedWaitText, repositoryFromRemote, repositoryOf } from "./computer-run-route.ts";
import { readJsonLines } from "../testing/json-lines.ts";
import { COMPUTER_COMMAND_MAX_CHARS } from "./computer-command.ts";
import { openUnansweredCommands, UNANSWERED_COMMAND_TEXT } from "./unanswered-commands.ts";

function home() {
  const root = mkdtempSync(join(tmpdir(), "run-route-"));
  for (const dir of ["site", ".laterdog/task-workspaces/dog/t1/repo", ".claude"]) mkdirSync(join(root, dir), { recursive: true });
  return root;
}

const probeWith = (runs: ComputerRuns, box: RunBox) => ({
  computer: async () => ({ state: "running" as const, box }),
  exit: async (inner: RunBox, job: { botId: string; id: string }) => {
    const state = await runs.poll(inner, runs.record(job.botId, job.id)!);
    return state.done && state.exitCode !== null ? { exitCode: state.exitCode } : null;
  },
  liveness: async () => "alive" as const,
  stop: async () => "gone" as const,
});

const outcome = (state: RunOutcome["state"], exitCode: number | null = 0): RunOutcome => ({ id: "abcd1234", state, exitCode, output: "ok", broughtBack: ["report.txt"], skipped: [], sentFiles: 2, sentBytes: 2048 });

function fakeRuns(result: RunOutcome, record: Partial<RunRecord> | null = null) {
  const calls: string[] = [];
  const runs = {
    record: () => record as RunRecord | null,
    run: async () => { calls.push("run"); return result; },
    finish: async () => { calls.push("finish"); return result; },
    leftBehind: async () => [],
  } as unknown as ComputerRuns;
  return { runs, calls };
}

describe("which folder a dog may send", () => {
  it("allows its working folder, any folder under it, and the home's own project folders, never hidden ones", () => {
    const root = home();
    const work = join(root, ".laterdog/task-workspaces/dog/t1");
    const ask = (folder: string) => allowedFolder(folder, { workingFolder: work, allowedRoots: [work], home: root });
    expect(ask("")).toBe(work);
    expect(ask(join(work, "repo"))).toBe(join(work, "repo"));
    expect(ask(join(root, "site"))).toBe(join(root, "site"));
    expect(ask(join(root, ".claude"))).toBeNull();
    expect(ask(root)).toBeNull();
    expect(ask(join(root, "missing"))).toBeNull();
  });
});

describe("a run_on_computer call", () => {
  const afterStart = (record: Partial<RunRecord>, before: () => void, after: () => void = () => {}) => ({
    record: () => null,
    run: async (_box: RunBox, input: { started?: (run: RunRecord) => void }) => {
      before();
      input.started?.(record as RunRecord);
      after();
      throw new Error("fetch failed");
    },
  } as unknown as ComputerRuns);
  const startedRecord = { id: "abcd1234", botId: "dog", command: "pnpm test", startedAt: 0 };

  it("names the run when something fails after the command started, stopped or not", async () => {
    const root = home();
    const call = (active: () => boolean, stop: () => void) => handleComputerRun({ botId: "dog", body: { command: "pnpm test", folder: join(root, "site") }, workingFolder: null, allowedRoots: [], home: root, active }, { runs: afterStart(startedRecord, stop), computer: async () => ({ box: {} as never }) });
    expect(await call(() => true, () => {})).toEqual({ status: 502, error: "fetch failed (run_id abcd1234). Call run_on_computer with run_id abcd1234 to check on that command before running it again." });
    let stopped = false;
    expect(await call(() => !stopped, () => { stopped = true; })).toEqual({ status: 409, error: "This turn ended. Call run_on_computer with run_id abcd1234 to check on that command before running it again." });
  });

  it("keeps the teammate request a run was first started for, through later calls and a reload, and names none otherwise", async () => {
    const root = home();
    const file = join(root, "computer-jobs.json");
    const jobs = new ComputerJobs(file);
    const started = (id: string) => ({ id, botId: "dog", command: "pnpm test", startedAt: 1 });
    const call = (id: string, errand: (() => string | undefined) | undefined, again = false) => {
      const runs = {
        record: () => (again ? { ...started(id), folder: join(root, "site") } : null),
        leftBehind: async () => [],
        finish: async () => ({ ...outcome("running", null), id }),
        run: async (_box: RunBox, input: { started?: (run: RunRecord) => void }) => { input.started?.(started(id) as RunRecord); return { ...outcome("running", null), id }; },
      } as unknown as ComputerRuns;
      const body = again ? { run_id: id } : { command: "pnpm test", folder: join(root, "site") };
      return handleComputerRun({ botId: "dog", threadId: "t1", body, workingFolder: null, allowedRoots: [], home: root, ...(errand ? { errand } : {}) }, { runs, computer: async () => ({ box: {} as never }), jobs });
    };
    const kept = () => new ComputerJobs(file).live("t1").map((job) => [job.id, job.errandId]);
    expect((await call("aaaa0001", () => "errand-1")).status).toBe(200);
    expect((await call("bbbb0002", () => undefined)).status).toBe(200);
    expect((await call("cccc0003", undefined)).status).toBe(200);
    expect((await call("aaaa0001", () => "errand-2", true)).status).toBe(200);
    expect((await call("bbbb0002", () => "errand-2", true)).status).toBe(200);
    expect(kept()).toEqual([["aaaa0001", "errand-1"], ["bbbb0002", undefined], ["cccc0003", undefined]]);
    jobs.started({ ...started("aaaa0001"), botId: "dog", threadId: "t1" });
    expect(kept()[0]).toEqual(["aaaa0001", "errand-1"]);
  });

  it("stops a run that was still starting when the person pressed Stop, and no other", async () => {
    const root = home();
    const jobs = new ComputerJobs(null);
    const asked: Array<[string, string]> = [];
    const stopJob = async (threadId: string, id: string) => { asked.push([threadId, id]); };
    const call = (before: () => void, after?: () => void) => handleComputerRun({ botId: "dog", threadId: "t1", body: { command: "pnpm test", folder: join(root, "site") }, workingFolder: null, allowedRoots: [], home: root }, { runs: afterStart(startedRecord, before, after), computer: async () => ({ box: {} as never }), jobs, stopJob });
    jobs.quiet("t1");
    await new Promise((resolve) => setTimeout(resolve, 5));
    await call(() => {});
    await call(() => {}, () => jobs.quiet("t1"));
    expect(asked).toEqual([]);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await call(() => jobs.quiet("t1"));
    expect(asked).toEqual([["t1", "abcd1234"]]);
  });

  it("never says nothing was run when asked about a run that may have started", async () => {
    const root = home();
    const record = { id: "abcd1234", folder: "/x" } as Partial<RunRecord>;
    const starting = async () => { throw Object.assign(new Error("starting"), { code: "still_starting" }); };
    const ask = (computer: () => Promise<{ box: RunBox }>, active = () => true) => handleComputerRun({ botId: "dog", body: { run_id: "abcd1234" }, workingFolder: null, allowedRoots: [], home: root, active }, { runs: fakeRuns(outcome("finished"), record).runs, computer });
    expect((await ask(starting)).text).toBe("Your cloud computer is still starting, so the command could not be checked yet. Call run_on_computer with run_id abcd1234 to check on that command before running it again.");
    expect((await ask(async () => ({ box: {} as never }), () => false)).error).toBe("This turn ended. Call run_on_computer with run_id abcd1234 to check on that command before running it again.");
  });

  it("does not say a run's computer was taken away when which computer holds it could not be read", async () => {
    const root = home();
    const record = { id: "abcd1234", botId: "dog", folder: join(root, "site"), command: "pnpm test", computerId: "cmp_own" };
    const jobs = new ComputerJobs(null);
    jobs.started({ id: "abcd1234", botId: "dog", threadId: "t1", command: "pnpm test", startedAt: 1, computerId: "cmp_own" });
    const followed = fakeRuns(outcome("failed", null), record);
    const answer = await handleComputerRun({ botId: "dog", threadId: "t1", body: { run_id: "abcd1234" }, workingFolder: null, allowedRoots: [], home: root }, { runs: followed.runs, computer: async () => ({ box: { computerId: "cmp_shared" } as RunBox, unplaced: true }), jobs });
    expect(answer).toEqual({ status: 502, error: `${COMPUTER_UNCHECKED_TEXT} Call run_on_computer with run_id abcd1234 to check on that command before running it again.` });
    expect(jobs.count("t1")).toBe(1);
  });

  it("does not take a stopped, unconfirmed run back into the jobs it follows", async () => {
    const root = home();
    const jobs = new ComputerJobs(null);
    const record = { id: "abcd1234", folder: "/x", botId: "dog", command: "pnpm test", startedAt: 0 } as Partial<RunRecord>;
    const unconfirmed: RunOutcome = { ...outcome("running", null), unconfirmed: true };
    await handleComputerRun({ botId: "dog", threadId: "t1", body: { run_id: "abcd1234" }, workingFolder: null, allowedRoots: [], home: root }, { runs: fakeRuns(unconfirmed, record).runs, computer: async () => ({ box: {} as never }), jobs });
    expect(jobs.live("t1")).toEqual([]);
  });

  it("does not call an unconfirmed run running", () => {
    const unconfirmed: RunOutcome = { ...outcome("running", null), unconfirmed: true };
    expect(outcomeText(unconfirmed).split("\n")[0]).toBe("Not confirmed as started on your cloud computer (run_id abcd1234).");
    expect(stoppedWaitText(unconfirmed)).toContain("The command is not confirmed as started (run_id abcd1234)");
    expect(stoppedWaitText(unconfirmed)).not.toContain("had not finished");
  });

  it("holds back the same command once when its start went unanswered, and not when the start was refused", async () => {
    const root = home();
    const commands = openUnansweredCommands(join(root, "unanswered-commands.json"));
    const sent: string[] = [];
    const call = (command: string, failure: Error) => handleComputerRun({ botId: "dog", body: { command, folder: join(root, "site") }, workingFolder: null, allowedRoots: [], home: root }, {
      runs: { record: () => null, run: async (_box: RunBox, input: { command: string; launching?: () => Promise<void> }) => { await input.launching?.(); sent.push(input.command); throw failure; } } as unknown as ComputerRuns,
      computer: async () => ({ box: {} as never }),
      commands: (botId) => commands.for(botId),
    });
    const lost = Object.assign(new Error("No answer came back when starting the command (run_id abcd1234)."), { code: "start_unconfirmed" });
    await call("pnpm deploy", lost);
    expect(await call("pnpm deploy", lost)).toEqual({ status: 409, error: UNANSWERED_COMMAND_TEXT });
    await call("pnpm build", new Error("starting the command: no room"));
    expect((await call("pnpm build", new Error("starting the command: no room"))).status).toBe(502);
    expect(sent).toEqual(["pnpm deploy", "pnpm build", "pnpm build"]);
  });

  it("holds back a finished command only when the caller was gone before it could be told", async () => {
    const root = home();
    const commands = openUnansweredCommands(join(root, "unanswered-commands.json"));
    let sent = 0;
    let here = true;
    const call = (leaves: boolean) => {
      here = true;
      return handleComputerRun({ botId: "dog", body: { command: "git push", folder: join(root, "site") }, workingFolder: null, allowedRoots: [], home: root, active: () => here }, {
        runs: { record: () => null, leftBehind: async () => [], run: async (_box: RunBox, input: { launching?: () => Promise<void> }) => { await input.launching?.(); sent += 1; here = !leaves; return outcome("finished"); } } as unknown as ComputerRuns,
        computer: async () => ({ box: {} as never }),
        commands: (botId) => commands.for(botId),
      });
    };
    await call(false);
    await call(false);
    await call(true);
    expect(sent).toBe(3);
    expect(await call(false)).toEqual({ status: 409, error: UNANSWERED_COMMAND_TEXT });
  });

  it("holds back a retry sent while the first run is still finishing for a caller who has gone", async () => {
    const root = home();
    const commands = openUnansweredCommands(join(root, "unanswered-commands.json"));
    let here = true;
    let finish = () => {};
    const stillFinishing = new Promise<void>((resolve) => { finish = resolve; });
    let launched = () => {};
    const started = new Promise<void>((resolve) => { launched = resolve; });
    const call = (active: () => boolean) => handleComputerRun({ botId: "dog", body: { command: "git push", folder: join(root, "site") }, workingFolder: null, allowedRoots: [], home: root, active }, {
      runs: { record: () => null, leftBehind: async () => [], run: async (_box: RunBox, input: { launching?: () => Promise<void> }) => { await input.launching?.(); launched(); await stillFinishing; return outcome("finished"); } } as unknown as ComputerRuns,
      computer: async () => ({ box: {} as never }),
      commands: (botId) => commands.for(botId),
    });
    const first = call(() => here);
    await started;
    here = false;
    expect(await call(() => true)).toEqual({ status: 409, error: UNANSWERED_COMMAND_TEXT });
    finish();
    await first;
  });

  it("keeps the run id when the turn was stopped while a start went unanswered", async () => {
    const root = home();
    let stopped = false;
    const runs = {
      record: () => null,
      run: async () => {
        stopped = true;
        throw Object.assign(new Error("No answer came back when starting the command (run_id abcd1234)."), { code: "start_unconfirmed" });
      },
    } as unknown as ComputerRuns;
    const answer = await handleComputerRun({ botId: "dog", body: { command: "pnpm test", folder: join(root, "site") }, workingFolder: null, allowedRoots: [], home: root, active: () => !stopped }, { runs, computer: async () => ({ box: {} as never }) });
    expect(answer).toEqual({ status: 502, error: "No answer came back when starting the command (run_id abcd1234)." });
  });

  it("runs a command, and finishes a run by its id, including one recorded by an older home that asked to rest the computer", async () => {
    const root = home();
    const computer = async () => ({ box: {} as never });
    const done = fakeRuns(outcome("finished"));
    const answer = await handleComputerRun({ botId: "dog", body: { command: "pnpm test", folder: join(root, "site") }, workingFolder: null, allowedRoots: [], home: root }, { runs: done.runs, computer });
    expect(answer.status).toBe(200);
    expect(done.calls).toEqual(["run"]);
    const later = fakeRuns(outcome("finished"), { id: "abcd1234", folder: "/x", restAfter: true } as Partial<RunRecord>);
    expect((await handleComputerRun({ botId: "dog", body: { run_id: "abcd1234" }, workingFolder: null, allowedRoots: [] }, { runs: later.runs, computer })).status).toBe(200);
    expect(later.calls).toEqual(["finish"]);
  });

  it("tells the dog and the diagnostics what a finished run left running, and looks only once the run has finished", async () => {
    const root = home();
    const dataDir = mkdtempSync(join(tmpdir(), "run-route-diag-"));
    const computer = async () => ({ box: { computerId: "cmp_dog" } as never });
    const asked: string[] = [];
    const runsLeaving = (result: RunOutcome) => ({
      record: () => null,
      run: async () => result,
      leftBehind: async (_box: unknown, record: { id: string }) => { asked.push(record.id); return [{ pid: 4242, command: "python3 arena.py serve" }]; },
    } as unknown as ComputerRuns);
    bindDiagnostics(dataDir);
    let answer: Awaited<ReturnType<typeof handleComputerRun>>;
    try {
      answer = await handleComputerRun({ botId: "heloc", threadId: "thread-1", body: { command: "python3 arena.py up", folder: join(root, "site") }, workingFolder: null, allowedRoots: [], home: root }, { runs: runsLeaving(outcome("finished")), computer });
      await handleComputerRun({ botId: "heloc", threadId: "thread-1", body: { command: "python3 arena.py serve", folder: join(root, "site") }, workingFolder: null, allowedRoots: [], home: root }, { runs: runsLeaving(outcome("running", null)), computer });
      await flushDiagnostics(dataDir);
    } finally {
      bindDiagnostics(null);
    }
    expect(answer.text).toContain("The command finished but left this running: python3 arena.py serve (pid 4242).");
    expect(answer.text).toContain("run it in the foreground with run_on_computer");
    expect(asked).toEqual(["abcd1234"]);
    const entries = readdirSync(join(dataDir, "diagnostics")).flatMap((file) => readJsonLines(join(dataDir, "diagnostics", file)));
    expect(entries).toEqual([expect.objectContaining({ kind: "computer.left-running", botId: "heloc", threadId: "thread-1", fields: expect.objectContaining({ via: "run", computer: "cmp_dog", runId: "abcd1234", names: "python3 arena.py", command: "python3 arena.py up" }) })]);
  });

  it("runs a command that names a chat attachment with the computer's copy, and says how to reach attachments when asked to send their folder", async () => {
    const root = home();
    const seen: string[] = [];
    const runs = { record: () => null, run: async (_box: RunBox, input: { command: string }) => { seen.push(input.command); return outcome("finished"); }, leftBehind: async () => [] } as unknown as ComputerRuns;
    const deps = {
      runs, computer: async () => ({ box: {} as RunBox }),
      attachments: async (_box: RunBox, _botId: string, threadId: string, command: string) => `${command} # placed for ${threadId}`,
    };
    await handleComputerRun({ botId: "dog", threadId: "t1", body: { command: "ffprobe /data/.laterdog/attachments/x.m4a", folder: join(root, "site") }, workingFolder: null, allowedRoots: [], home: root }, deps);
    expect(seen).toEqual(["ffprobe /data/.laterdog/attachments/x.m4a # placed for t1"]);
    const refused = await handleComputerRun({ botId: "dog", threadId: "t1", body: { command: "ls", folder: "/data/.laterdog/attachments" }, workingFolder: null, allowedRoots: [], home: root },
      { ...deps, managedScope: () => null });
    expect(refused).toEqual({ status: 403, error: ATTACHMENTS_NOT_A_FOLDER });
  });

  it("refuses an unknown run, a missing command and a folder outside the home", async () => {
    const computer = async () => { throw new Error("not reached"); };
    const none = fakeRuns(outcome("finished"));
    expect((await handleComputerRun({ botId: "dog", body: { run_id: "ffff0000" }, workingFolder: null, allowedRoots: [] }, { runs: none.runs, computer })).status).toBe(404);
    expect((await handleComputerRun({ botId: "dog", body: {}, workingFolder: null, allowedRoots: [] }, { runs: none.runs, computer })).status).toBe(400);
    expect((await handleComputerRun({ botId: "dog", body: { command: "ls", folder: "/etc" }, workingFolder: null, allowedRoots: [], home: home() }, { runs: none.runs, computer })).status).toBe(400);
  });

  it("runs a command long enough to write a whole file, and refuses one past the limit with its length and what to do instead", async () => {
    const root = home();
    const computer = async () => ({ box: {} as never });
    const wrote = fakeRuns(outcome("finished"));
    const page = `cat > page.html <<'EOF'\n${"<p>row</p>\n".repeat(4_000)}EOF`;
    expect(page.length).toBeGreaterThan(40_000);
    const ran = await handleComputerRun({ botId: "dog", body: { command: page, folder: join(root, "site") }, workingFolder: null, allowedRoots: [], home: root }, { runs: wrote.runs, computer });
    expect(ran.status).toBe(200);
    expect(wrote.calls).toEqual(["run"]);
    const refused = fakeRuns(outcome("finished"));
    const tooLong = await handleComputerRun({ botId: "dog", body: { command: "x".repeat(COMPUTER_COMMAND_MAX_CHARS + 1), folder: join(root, "site") }, workingFolder: null, allowedRoots: [], home: root }, { runs: refused.runs, computer });
    expect(tooLong).toEqual({ status: 400, error: "The command is 50,001 characters, longer than 50,000; write the text to a file in parts, or put the command in a script file in the folder and run that." });
    expect(refused.calls).toEqual([]);
  });

  it("counts a command that ran and exited non-zero as a result, not a failed tool call", async () => {
    const root = home();
    const computer = async () => ({ box: {} as never });
    const failingTests = fakeRuns(outcome("finished", 1));
    const answer = await handleComputerRun({ botId: "dog", body: { command: "pnpm test", folder: join(root, "site") }, workingFolder: null, allowedRoots: [], home: root }, { runs: failingTests.runs, computer });
    expect(answer.failed).toBe(false);
    expect(answer.text).toContain("exit code 1");
  });

  it("asks for the computer with the repository a folder is cloned from, so a new computer can start from its environment", async () => {
    const root = home();
    const site = join(root, "site");
    spawnSync("git", ["init", "-q", site]);
    spawnSync("git", ["-C", site, "remote", "add", "origin", "https://github.com/acme/site.git"]);
    expect(repositoryOf(site)).toBe("acme/site");
    expect(repositoryOf(join(root, ".claude"))).toBeNull();
    const asked: unknown[] = [];
    const computer = async (_botId: string, options?: { repository?: string }) => { asked.push(options); return { box: {} as never }; };
    await handleComputerRun({ botId: "dog", body: { command: "pnpm test", folder: site }, workingFolder: null, allowedRoots: [], home: root }, { runs: fakeRuns(outcome("finished")).runs, computer });
    const plain = join(root, "plain");
    mkdirSync(plain);
    await handleComputerRun({ botId: "dog", body: { command: "pnpm test", folder: plain }, workingFolder: null, allowedRoots: [], home: root }, { runs: fakeRuns(outcome("finished")).runs, computer, repositoryOf: () => null });
    expect(asked).toEqual([{ repository: "acme/site", budgetMs: WAIT_IN_ONE_CALL_MS }, { budgetMs: WAIT_IN_ONE_CALL_MS }]);
  });

  it("reads only a GitHub owner/name out of a remote, never its credentials", () => {
    expect(repositoryFromRemote("https://github.com/acme/site.git\n")).toBe("acme/site");
    expect(repositoryFromRemote("https://x-access-token:secret@github.com/acme/site")).toBe("acme/site");
    expect(repositoryFromRemote("git@github.com:acme/site.js.git")).toBe("acme/site.js");
    expect(repositoryFromRemote("ssh://git@github.com/acme/site/")).toBe("acme/site");
    for (const remote of ["https://gitlab.com/acme/site.git", "https://github.com/acme", "https://github.com/acme/site/tree/main", "https://github.com/acme/..", "/srv/git/site.git"]) {
      expect(repositoryFromRemote(remote)).toBeNull();
    }
  });

  it("tells the dog what ran, what came back and the end of the output", () => {
    expect(outcomeText(outcome("finished"))).toBe("Finished on your cloud computer with exit code 0 (run_id abcd1234).\nSent 2 changed file(s), 2 KB.\nBrought back 1 file(s): report.txt.\n\nOutput (end):\nok");
  });
});

describe("starting the computer inside one run_on_computer call", () => {
  const ask = (root: string, active?: () => boolean) => ({ botId: "dog", body: { command: "pnpm test", folder: join(root, "site") }, workingFolder: null, allowedRoots: [], home: root, ...(active ? { active } : {}) });

  it("never runs the command once the turn that asked has ended during startup", async () => {
    const root = home();
    let active = true;
    const asked: Array<{ wanted?: () => boolean }> = [];
    const computer = async (_botId: string, options?: { wanted?: () => boolean }) => { asked.push(options ?? {}); active = false; return { box: {} as never }; };
    const runs = fakeRuns(outcome("finished"));
    const answer = await handleComputerRun(ask(root, () => active), { runs: runs.runs, computer });
    expect(answer.status).toBe(409);
    expect(runs.calls).toEqual([]);
    expect(asked[0].wanted?.()).toBe(false);
  });

  it("answers that the computer is still starting, without running anything, when one call's window ends", async () => {
    const root = home();
    const computer = async () => { throw Object.assign(new Error("still starting"), { code: "still_starting" }); };
    const runs = fakeRuns(outcome("finished"));
    const answer = await handleComputerRun(ask(root), { runs: runs.runs, computer });
    expect(answer).toEqual({ status: 200, text: STILL_STARTING_TEXT });
    expect(runs.calls).toEqual([]);
  });

  it.each([[0, WAIT_IN_ONE_CALL_MS], [200_000, WAIT_IN_ONE_CALL_MS - 200_000], [239_000, 1_000]])("after %i ms of startup, leaves %i ms of the call's window for sending and the command", async (startupMs, waitMs) => {
    const root = home();
    let at = 1_000_000;
    const waits: unknown[] = [];
    const runs = { record: () => null, run: async (_box: unknown, input: { left: () => number }) => { waits.push(input.left()); return outcome("finished"); }, finish: async () => outcome("finished"), leftBehind: async () => [] } as unknown as ComputerRuns;
    const computer = async () => { at += startupMs; return { box: {} as never }; };
    await handleComputerRun(ask(root), { runs, computer, now: () => at });
    expect(waits).toEqual([waitMs]);
  });
});

describe("one run_on_computer call with the real run store", () => {
  function fakeBox(options: { onWrite?: () => Promise<void> | void; onPoll?: () => void; exitCode?: number } = {}) {
    const execs: Array<{ command: string; timeoutMs: number }> = [];
    const box: RunBox = {
      async exec(command, timeoutMs) {
        execs.push({ command, timeoutMs });
        if (command.startsWith("test -d")) return { exitCode: 0, stdout: "no\n", stderr: "" };
        if (command.includes("cat runs/.logs/")) options.onPoll?.();
        if (command.includes("cat runs/.logs/")) return { exitCode: 0, stdout: options.exitCode === undefined ? "<<<\n" : `${options.exitCode}\n<<<\nok`, stderr: "" };
        if (command.includes("nohup")) return { exitCode: 0, stdout: "started\n", stderr: "" };
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      async write() { await options.onWrite?.(); },
      async read() { return Buffer.alloc(0); },
    };
    return { box, execs };
  }
  function setup() {
    const root = home();
    writeFileSync(join(root, "site/page.ts"), "export const page = 1;\n");
    const clock = { at: 1_000_000, slept: 0 };
    const runs = new RealComputerRuns(join(root, "state"), { now: () => clock.at, sleep: async (ms) => { clock.at += ms; clock.slept += ms; } });
    return { root, clock, runs, ask: (active?: () => boolean) => ({ botId: "dog", body: { command: "pnpm test", folder: join(root, "site") } as Record<string, unknown>, workingFolder: null, allowedRoots: [], home: root, ...(active ? { active } : {}) }) };
  }
  const launched = (execs: Array<{ command: string }>) => execs.filter((exec) => exec.command.includes("nohup")).length;

  it("counts a 70 s transfer after a 60 s wake against the same window, leaving 110 s for the command", async () => {
    const { clock, runs, ask } = setup();
    const { box, execs } = fakeBox({ onWrite: () => { clock.at += 70_000; } });
    const computer = async () => { clock.at += 60_000; return { box }; };
    const answer = await handleComputerRun(ask(), { runs, computer, now: () => clock.at });
    expect(answer.text).toContain("Still running");
    expect(launched(execs)).toBe(1);
    expect(clock.slept).toBe(110_000);
    expect(clock.at - 1_000_000).toBe(WAIT_IN_ONE_CALL_MS);
    expect(Math.max(...execs.filter((exec) => exec.command.includes("cat runs/.logs/")).map((exec) => exec.timeoutMs))).toBeLessThanOrEqual(30_000);
  });

  it("never launches the command when the turn ends while the folder is still uploading", async () => {
    const { root, runs, ask } = setup();
    let active = true;
    let release = () => {};
    let writing = false;
    const { box, execs } = fakeBox({ onWrite: () => { writing = true; return new Promise<void>((done) => { release = done; }); } });
    const computer = async () => ({ box });
    const pending = handleComputerRun(ask(() => active), { runs, computer });
    while (!writing) await new Promise((done) => setImmediate(done));
    active = false;
    release();
    const answer = await pending;
    expect(answer.status).toBe(409);
    expect(answer.text).toBeUndefined();
    expect(launched(execs)).toBe(0);
    expect(readdirSync(join(root, "state/dog")).filter((name) => name.startsWith("run-"))).toEqual([]);
  });

  it("never launches the command once sending the folder used up the call's window, and keeps what was sent", async () => {
    const { root, clock, runs, ask } = setup();
    const { box, execs } = fakeBox({ onWrite: () => { clock.at += 500_000; } });
    const computer = async () => ({ box });
    const answer = await handleComputerRun(ask(() => true), { runs, computer, now: () => clock.at });
    expect(answer).toEqual({ status: 200, text: WINDOW_ENDED_TEXT });
    expect(launched(execs)).toBe(0);
    expect(readdirSync(join(root, "state/dog")).filter((name) => name.startsWith("run-"))).toEqual([]);
    expect(readdirSync(join(root, "state/dog")).filter((name) => name.endsWith(".sent.json"))).toHaveLength(1);
  });

  it("leaves a finished run's files for the next call when the window is used up, then brings them back by run_id", async () => {
    const { clock, runs, ask } = setup();
    let polled = false;
    const { box, execs } = fakeBox({ exitCode: 0, onPoll: () => { if (!polled) clock.at += WAIT_IN_ONE_CALL_MS; polled = true; } });
    const computer = async () => ({ box });
    const first = await handleComputerRun(ask(), { runs, computer, now: () => clock.at });
    expect(first.text).toMatch(/^Finished on your cloud computer with exit code 0 \(run_id [0-9a-f]{8}\); its files are still there\./);
    expect(execs.some((exec) => exec.command.includes("python3 -c"))).toBe(false);
    const runId = /run_id ([0-9a-f]{8})/.exec(first.text!)![1];
    const second = await handleComputerRun({ ...ask(), body: { run_id: runId } }, { runs, computer, now: () => clock.at });
    expect(second.text).toContain("Finished on your cloud computer with exit code 0");
    expect(second.text).not.toContain("still there");
    expect(execs.some((exec) => exec.command.includes("python3 -c"))).toBe(true);
  });

  it("remembers remote outputs across the wait window, records a background completion, and retries without provisioning", async () => {
    const { root, clock, runs, ask } = setup();
    const going = fakeBox();
    const request = ask();
    const first = await handleComputerRun({ ...request, body: { ...request.body, outputs: "remote" } }, {
      runs, computer: async () => ({ box: going.box }), now: () => clock.at,
    });
    expect(first.text).toContain("Still running");
    expect(launched(going.execs)).toBe(1);
    const runId = /run_id ([0-9a-f]{8})/.exec(first.text!)![1];
    const record = runs.record("dog", runId)!;
    expect(record.outputs).toBe("remote");
    const finished = fakeBox({ exitCode: 0 });
    await expect(runs.ended(finished.box, record)).resolves.toMatchObject({ exitCode: 0 });

    const afterRestart = new RealComputerRuns(join(root, "state"));
    const offline = async () => { throw new Error("the computer must stay asleep"); };
    const resumed = await handleComputerRun({ ...request, body: { run_id: runId } }, { runs: afterRestart, computer: offline });
    expect(resumed).toMatchObject({ status: 200, failed: false });
    expect(resumed.text).toContain("Files were kept on your cloud computer");
    expect(resumed.text).not.toContain("It changed no files here.");
    expect(finished.execs.some((exec) => exec.command.includes("python3 -c"))).toBe(false);
    expect((await handleComputerRun({ ...request, body: { run_id: runId, outputs: "home" } }, { runs: afterRestart, computer: offline })).status).toBe(409);
  });

  it("keeps a run that outlives its call counted for its chat until a later call brings it back", async () => {
    const { clock, runs, ask } = setup();
    const jobs = new ComputerJobs(null, { now: () => clock.at });
    const going = fakeBox();
    const first = await handleComputerRun({ ...ask(), threadId: "t1" }, { runs, jobs, computer: async () => ({ box: going.box }), now: () => clock.at });
    expect(first.text).toContain("Still running");
    const runId = /run_id ([0-9a-f]{8})/.exec(first.text!)![1];
    expect(jobs.live("t1").map((job) => [job.id, job.botId, job.command])).toEqual([[runId, "dog", "pnpm test"]]);
    expect(await jobs.check(probeWith(runs, going.box))).toEqual([]);
    expect(jobs.count("t1")).toBe(1);
    const finished = fakeBox({ exitCode: 0 });
    const second = await handleComputerRun({ ...ask(), body: { run_id: runId }, threadId: "t1" }, { runs, jobs, computer: async () => ({ box: finished.box }), now: () => clock.at });
    expect(second.text).toContain("Finished on your cloud computer with exit code 0");
    expect(jobs.count("t1")).toBe(0);
  });

  it("ends a job that finished while nobody waited on it, leaving its files for the next call", async () => {
    const { clock, runs, ask } = setup();
    const jobs = new ComputerJobs(null, { now: () => clock.at });
    const first = await handleComputerRun({ ...ask(), threadId: "t1" }, { runs, jobs, computer: async () => ({ box: fakeBox().box }), now: () => clock.at });
    const runId = /run_id ([0-9a-f]{8})/.exec(first.text!)![1];
    const finished = fakeBox({ exitCode: 0 });
    expect(await jobs.check(probeWith(runs, finished.box))).toEqual([runId]);
    expect(jobs.count("t1")).toBe(0);
    expect(jobs.unannounced().map((job) => [job.id, job.end.how])).toEqual([[runId, "finished"]]);
    const read = await handleComputerRun({ ...ask(), body: { run_id: runId }, threadId: "t1" }, { runs, jobs, computer: async () => ({ box: finished.box }), now: () => clock.at });
    expect(read.text).toContain("Finished on your cloud computer with exit code 0");
    expect(jobs.unannounced()).toEqual([]);
  });

  it("lets another call on the same computer finish when an overlapping call is abandoned", async () => {
    const { runs, ask } = setup();
    let activeA = true;
    let releaseB = () => {};
    const { box } = fakeBox({ exitCode: 0 });
    let writingB = false;
    const blocked: RunBox = { ...box, write: () => { writingB = true; return new Promise<void>((done) => { releaseB = done; }); } };
    let wake = () => {};
    const woke = new Promise<void>((done) => { wake = done; });
    const computerA = async () => { await woke; activeA = false; return { box }; };
    const computerB = async () => ({ box: blocked });
    const a = handleComputerRun(ask(() => activeA), { runs, computer: computerA });
    const b = handleComputerRun(ask(), { runs, computer: computerB });
    while (!writingB) await new Promise((done) => setImmediate(done));
    wake();
    expect((await a).status).toBe(409);
    releaseB();
    const answer = await b;
    expect(answer.status).toBe(200);
    expect(answer.text).toContain("Finished on your cloud computer with exit code 0");
  });
});

it("rejects unassigned mounted directories without checking their files or starting a computer", async () => {
  const computer = vi.fn();
  const result = await handleComputerRun({ botId: "one", threadId: "chat", workingFolder: "/data/task-workspaces/one/chat",
    allowedRoots: ["/data/task-workspaces/one/chat"], body: { command: "pwd", folder: "/data/task-workspaces/one/other" } }, {
    computer, runs: {} as ComputerRuns, managedScope: () => ({ owner: "one", id: "task-other", path: "/data/task-workspaces/one/other" }),
  });
  expect(result.status).toBe(403);
  expect(computer).not.toHaveBeenCalled();
});
