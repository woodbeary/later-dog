import { describe, expect, it } from "vitest";
import type { WireMessage } from "../../shared/wire.ts";
import { ComputerJobs, type ComputerJob } from "./computer-jobs.ts";
import { MAX_RUN_MS } from "./computer-runs.ts";
import type { SteerOutcome } from "../contracts.ts";
import { createJobWake, jobSteerPrompt, jobWakeLine, jobWakePrompt, WAKE_FRESH_MS, type JobWakeHost } from "./job-wake.ts";

const NOW = 10_000_000_000;
const job = (id: string, threadId = "t1", startedAt = NOW - 60_000): ComputerJob => ({ id, botId: "scout", threadId, command: "pnpm test", startedAt });
const flush = async () => { for (let i = 0; i < 4; i += 1) await new Promise<void>((resolve) => setImmediate(resolve)); };
type How = "finished" | "failed" | "stopped" | "asleep" | "gone" | "overdue";
const end = (how: How = "finished", at = NOW - 1_000) => ({ how, ...(how === "finished" || how === "failed" ? { exitCode: how === "finished" ? 0 : 1 } : {}), at });

function setup(over: Partial<JobWakeHost> = {}) {
  const jobs = new ComputerJobs(null);
  const path: WireMessage[] = [{ id: "user-1", role: "user", kind: "text", text: "Build it", at: "" } as unknown as WireMessage];
  const turns: Array<{ threadId: string; prompt: string; request: string }> = [];
  let free = true;
  const overRequests = new Set<string>();
  const host: JobWakeHost = {
    dog: (threadId) => (threadId.startsWith("room") ? null : { botId: "scout", name: "Scout" }),
    free: () => free,
    path: () => path,
    errandOver: (ending) => overRequests.has(ending.id),
    request: () => "user-1",
    append: (_threadId, message) => { const row = { ...message, id: `m${path.length}`, at: "" } as unknown as WireMessage; path.push(row); return row; },
    start: async (_botId, threadId, prompt, request) => { turns.push({ threadId, prompt, request }); },
    blocked: () => false,
    now: () => NOW,
    ...over,
  };
  const lines = () => path.filter((row) => row.tool?.pickup === "computer").map((row) => row.tool!.name);
  return { jobs, path, lines, turns, wake: createJobWake(jobs, host), busy: (value: boolean) => { free = !value; }, finishedRequest: (...ids: string[]) => { for (const id of ids) overRequests.add(id); } };
}

const ended = (jobs: ComputerJobs, id: string, how: How = "finished", threadId = "t1", at = NOW - 1_000, startedAt?: number) => {
  jobs.started(job(id, threadId, startedAt));
  jobs.finished(id, end(how, at));
};

describe("waking a dog when a job on its computer ends", () => {
  it("keeps a held job's ending without a turn or a line, and still wakes for one that is not held", async () => {
    const { jobs, lines, turns, wake } = setup({ held: (ending) => ending.startedAt < NOW - 30_000 });
    ended(jobs, "aaaa0001", "finished", "t1", NOW - 1_000, NOW - 60_000);
    ended(jobs, "aaaa0002", "overdue", "t2", NOW - 1_000, NOW - 60_000);
    ended(jobs, "aaaa0003", "finished", "t3", NOW - 1_000, NOW - 10_000);
    expect(wake.deliver()).toEqual(["t3"]);
    await flush();
    expect(turns.map((turn) => turn.threadId)).toEqual(["t3"]);
    expect(lines()).toHaveLength(1);
    expect(jobs.unannounced().map((ending) => ending.id)).toEqual(["aaaa0001", "aaaa0002"]);
  });

  it("starts one turn with a note saying how it ended and which run id to read, then writes the line", async () => {
    const { jobs, lines, turns, wake } = setup();
    ended(jobs, "aaaa0001", "failed");
    expect(wake.deliver()).toEqual(["t1"]);
    await flush();
    expect(turns).toHaveLength(1);
    expect(turns[0]!.prompt).toContain("failed with exit code 1");
    expect(turns[0]!.prompt).toContain('run_id "aaaa0001"');
    expect(turns[0]!.prompt).toContain("not typed by the person");
    expect(turns[0]!.request).toBe("user-1");
    expect(lines()).toEqual(["recovery: Scout's command “pnpm test” failed, so it is carrying on."]);
  });

  it("writes no line and keeps the ending until the turn has really started", async () => {
    let release: () => void = () => {};
    const { jobs, lines, wake } = setup({ start: () => new Promise<void>((resolve) => { release = resolve; }) });
    ended(jobs, "aaaa0001");
    wake.deliver();
    await flush();
    expect(lines()).toEqual([]);
    expect(jobs.unannounced()).toHaveLength(1);
    expect(wake.deliver()).toEqual([]);
    release();
    await flush();
    expect(lines()).toHaveLength(1);
    expect(jobs.unannounced()).toEqual([]);
  });

  it("wakes once per job, ever", async () => {
    const { jobs, turns, wake } = setup();
    ended(jobs, "aaaa0001");
    wake.deliver(); await flush();
    expect(wake.deliver()).toEqual([]);
    expect(turns).toHaveLength(1);
  });

  it("wakes at most twice per message from the person, then says once that it did not wake the dog", async () => {
    const { jobs, lines, turns, wake, path } = setup();
    for (let index = 1; index <= 5; index += 1) {
      ended(jobs, `c000000${index}`);
      wake.deliver(); await flush();
    }
    expect(turns).toHaveLength(2);
    expect(lines().filter((line) => line.startsWith("recovery:"))).toHaveLength(2);
    expect(lines().filter((line) => line === "notice: Scout's command “pnpm test” finished. Scout was not woken for it.")).toHaveLength(3);
    path.push({ id: "user-2", role: "user", kind: "text", text: "Again", at: "" } as unknown as WireMessage);
    ended(jobs, "c0000006");
    wake.deliver(); await flush();
    expect(turns).toHaveLength(3);
  });

  it("keeps an ending older than 30 minutes for the chat's next turn instead of dropping it, and never says it was not woken", async () => {
    const { jobs, lines, turns, wake, busy, path } = setup();
    ended(jobs, "aaaa0001", "finished", "t1", NOW - WAKE_FRESH_MS - 1);
    busy(true);
    wake.deliver(); await flush();
    busy(false);
    wake.deliver(); await flush();
    expect(turns).toEqual([]);
    expect(lines()).toEqual([]);
    expect(jobs.unannounced()).toHaveLength(1);
    path.push({ id: "user-2", role: "user", kind: "text", text: "How did it go?", at: NOW } as unknown as WireMessage);
    expect(wake.deliver()).toEqual(["t1"]);
    await flush();
    expect(turns[0]!.prompt).toContain('run_id "aaaa0001"');
    expect(jobs.unannounced()).toEqual([]);
  });

  it("does not wake for a job that ran longer than a run may take", async () => {
    const { jobs, lines, turns, wake } = setup();
    ended(jobs, "aaaa0001", "finished", "t1", NOW - 1_000, NOW - 1_000 - MAX_RUN_MS - 1);
    wake.deliver(); await flush();
    expect(turns).toEqual([]);
    expect(lines()).toEqual(["notice: Scout's command “pnpm test” finished. Scout was not woken for it."]);
  });

  it("does not wake for a job later.dog stopped at the longest a run may take, and says it was stopped after that time", async () => {
    const { jobs, lines, turns, wake } = setup();
    ended(jobs, "aaaa0001", "overdue", "t1", NOW - 1_000, NOW - 1_000 - MAX_RUN_MS);
    wake.deliver(); await flush();
    expect(turns).toEqual([]);
    expect(lines()).toEqual(["notice: Scout's command “pnpm test” was stopped after 2 hours. Scout was not woken for it."]);
    expect(jobs.unannounced()).toEqual([]);
  });

  it.each([
    ["gone", "notice: Scout's command “pnpm test” was stopped after 2 hours. Scout was not woken for it."],
    ["partial", "notice: Scout's command “pnpm test” was stopped after 2 hours, but part of it may still be running. Scout was not woken for it."],
    ["alive", "notice: Scout's command “pnpm test” ran past 2 hours and later.dog could not stop it. later.dog is no longer watching it; it ends when Scout's computer next goes to sleep. Scout was not woken for it."],
  ] as const)("says what happened when later.dog tried to stop a job at 2 hours and the stop answered %s", async (stop, line) => {
    const { jobs, lines, turns, wake } = setup();
    jobs.started(job("aaaa0001", "t1", NOW - 1_000 - MAX_RUN_MS));
    jobs.finished("aaaa0001", { how: "overdue", stop, at: NOW - 1_000 });
    wake.deliver(); await flush();
    expect(turns).toEqual([]);
    expect(lines()).toEqual([line]);
  });

  it("keeps a clean ending of a finished teammate request with no turn and no line", async () => {
    const { jobs, lines, turns, wake, finishedRequest } = setup();
    finishedRequest("aaaa0001");
    ended(jobs, "aaaa0001");
    wake.deliver(); await flush();
    wake.deliver(); await flush();
    expect(turns).toEqual([]);
    expect(lines()).toEqual([]);
    expect(jobs.unannounced().map((ending) => ending.id)).toEqual(["aaaa0001"]);
  });

  const notStopped = "notice: Scout's command “pnpm test” ran past 2 hours and later.dog could not stop it. later.dog is no longer watching it; it ends when Scout's computer next goes to sleep. Scout was not woken for it.";
  const overdue = (jobs: ComputerJobs, id: string, stop: "gone" | "partial" | "alive") => {
    jobs.started(job(id, "t1", NOW - 1_000 - MAX_RUN_MS));
    jobs.finished(id, { how: "overdue", stop, at: NOW - 1_000 });
  };

  it.each([
    ["one stopped and one not stopped", (jobs: ComputerJobs) => { overdue(jobs, "aaaa0001", "gone"); overdue(jobs, "aaaa0002", "alive"); },
      ["notice: Scout's command “pnpm test” was stopped after 2 hours. Scout was not woken for it.", notStopped]],
    ["one stopped in part and one not stopped", (jobs: ComputerJobs) => { overdue(jobs, "aaaa0001", "partial"); overdue(jobs, "aaaa0002", "alive"); },
      ["notice: Scout's command “pnpm test” was stopped after 2 hours, but part of it may still be running. Scout was not woken for it.", notStopped]],
    ["one not stopped and one that finished after more than 2 hours", (jobs: ComputerJobs) => { overdue(jobs, "aaaa0001", "alive"); ended(jobs, "aaaa0002", "finished", "t1", NOW - 1_000, NOW - 1_000 - MAX_RUN_MS - 1); },
      [notStopped, "notice: Scout's command “pnpm test” finished. Scout was not woken for it."]],
    ["two not stopped", (jobs: ComputerJobs) => { overdue(jobs, "aaaa0001", "alive"); overdue(jobs, "aaaa0002", "alive"); },
      ["notice: Scout's 2 commands (“pnpm test”, “pnpm test”) ran past 2 hours and later.dog could not stop them. later.dog is no longer watching them; they end when Scout's computer next goes to sleep. Scout was not woken for them."]],
    ["two stopped and one stopped in part", (jobs: ComputerJobs) => { overdue(jobs, "aaaa0001", "gone"); overdue(jobs, "aaaa0002", "partial"); overdue(jobs, "aaaa0003", "gone"); },
      ["notice: Scout's 2 commands (“pnpm test”, “pnpm test”) were stopped after 2 hours. Scout was not woken for them.", "notice: Scout's command “pnpm test” was stopped after 2 hours, but part of it may still be running. Scout was not woken for it."]],
    ["two plain endings", (jobs: ComputerJobs) => { ended(jobs, "aaaa0001", "finished", "t1", NOW - 1_000, NOW - 1_000 - MAX_RUN_MS - 1); ended(jobs, "aaaa0002", "failed", "t1", NOW - 1_000, NOW - 1_000 - MAX_RUN_MS - 1); },
      ["notice: Scout's 2 commands (“pnpm test”, “pnpm test”) ended. Scout was not woken for it."]],
  ] as const)("never calls a command ended when later.dog could not stop it, for %s ending in the same check", async (_label, arrange, want) => {
    const { jobs, lines, turns, wake } = setup();
    arrange(jobs);
    wake.deliver(); await flush();
    expect(turns).toEqual([]);
    expect(lines()).toEqual(want);
    expect(jobs.unannounced()).toEqual([]);
  });

  it("makes one turn for several jobs ending close together", async () => {
    const { jobs, turns, lines, wake } = setup();
    ended(jobs, "aaaa0001");
    ended(jobs, "aaaa0002");
    wake.deliver(); await flush();
    expect(turns).toHaveLength(1);
    expect(turns[0]!.prompt).toContain('"aaaa0001"');
    expect(turns[0]!.prompt).toContain('"aaaa0002"');
    expect(lines()).toEqual(["recovery: Scout's 2 commands (“pnpm test”, “pnpm test”) ended, so it is carrying on."]);
  });

  it("waits while the chat is not free, and never drops a fresh ending", async () => {
    const { jobs, turns, wake, busy } = setup();
    ended(jobs, "aaaa0001", "asleep");
    busy(true);
    expect(wake.deliver()).toEqual([]);
    expect(jobs.unannounced()).toHaveLength(1);
    busy(false);
    expect(wake.deliver()).toEqual(["t1"]);
    await flush();
    expect(turns[0]!.prompt).toContain("your cloud computer went to sleep before later.dog could read the result");
  });

  it.each<[How, string, string]>([
    ["asleep", "Scout's computer went to sleep before later.dog could read the result of its command “pnpm test”", "could not be read: your cloud computer went to sleep before later.dog could read the result"],
    ["gone", "Scout's computer was removed before later.dog could read the result of its command “pnpm test”", "could not be read: your cloud computer was removed before later.dog could read the result"],
    ["stopped", "Scout's computer went to sleep or was removed before later.dog could read the result of its command “pnpm test”", "could not be read: your cloud computer went to sleep or was removed before later.dog could read the result"],
  ])("tells the dog and the chat the truth for an ending recorded as %s, never that the command was stopped", async (how, line, note) => {
    const { jobs, lines, turns, wake } = setup();
    ended(jobs, "aaaa0001", how);
    wake.deliver(); await flush();
    expect(lines()).toEqual([`recovery: ${line}, so it is carrying on.`]);
    expect(turns[0]!.prompt).toContain(note);
    expect(turns[0]!.prompt).not.toContain("was stopped");
    const late = setup();
    ended(late.jobs, "aaaa0002", how, "t1", NOW - WAKE_FRESH_MS - 1);
    late.wake.deliver(); await flush();
    expect(late.lines()).toEqual([]);
    expect(late.jobs.unannounced()).toHaveLength(1);
  });

  it("keeps the ending when the account cannot take the turn yet, with no line until it starts", async () => {
    let refuse = true;
    const { jobs, lines, turns, wake } = setup({
      start: async (_botId, threadId, prompt, request) => { if (refuse) throw new Error("blocked"); turns.push({ threadId, prompt, request }); },
      blocked: () => true,
    });
    ended(jobs, "aaaa0001");
    wake.deliver(); await flush();
    expect(jobs.unannounced()).toHaveLength(1);
    expect(lines()).toEqual([]);
    refuse = false;
    wake.deliver(); await flush();
    expect(turns).toHaveLength(1);
    expect(lines()).toHaveLength(1);
    expect(jobs.unannounced()).toEqual([]);
  });

  it("keeps the ending for the next start when later.dog is stopping as the turn starts", async () => {
    let stopping = true;
    const named: string[][] = [];
    const { jobs, lines, wake } = setup({
      start: async (_botId, _threadId, _prompt, _request, ids) => { named.push([...ids]); if (stopping) throw new Error("shutting down"); },
      halted: () => stopping,
    });
    ended(jobs, "aaaa0001");
    wake.deliver(); await flush();
    expect(jobs.unannounced()).toHaveLength(1);
    expect(lines()).toEqual([]);
    stopping = false;
    wake.deliver(); await flush();
    expect(named).toEqual([["aaaa0001"], ["aaaa0001"]]);
    expect(jobs.unannounced()).toEqual([]);
    expect(lines()).toHaveLength(1);
  });

  it("says when the turn could not start for any other reason", async () => {
    const { jobs, lines, wake } = setup({ start: async () => { throw new Error("engine missing"); } });
    ended(jobs, "aaaa0001");
    wake.deliver(); await flush();
    expect(jobs.unannounced()).toEqual([]);
    expect(lines()).toHaveLength(1);
    expect(lines()[0]).toContain("could not carry on");
  });

  it("nothing for a job the dog read itself or one the person stopped", () => {
    const { jobs, turns, wake } = setup();
    ended(jobs, "aaaa0001");
    jobs.ended("aaaa0001");
    jobs.started(job("aaaa0002"));
    jobs.quiet("t1");
    jobs.finished("aaaa0002", end());
    expect(wake.deliver()).toEqual([]);
    expect(turns).toEqual([]);
  });

  it("does not wake a group chat's dog, and does not keep the ending", () => {
    const { jobs, turns, wake } = setup();
    ended(jobs, "aaaa0001", "finished", "room-thread");
    expect(wake.deliver()).toEqual([]);
    expect(turns).toEqual([]);
    expect(jobs.unannounced()).toEqual([]);
  });

  it("says once, without waking, that a job ended without a result", async () => {
    const { jobs, lines, turns, wake } = setup();
    jobs.started(job("aaaa0001"));
    jobs.finished("aaaa0001", { how: "lost", at: NOW - 1_000 });
    wake.deliver(); await flush();
    expect(turns).toEqual([]);
    expect(lines()).toEqual(["notice: Scout's command “pnpm test” on its computer ended without a result."]);
    expect(jobs.unannounced()).toEqual([]);
  });

  const cutOff = (jobs: ComputerJobs, id: string, at = NOW - 1_000) => {
    jobs.started({ ...job(id), durable: true });
    jobs.finished(id, { how: "lost", restarted: true, at });
  };
  const person = (path: WireMessage[], id: string) => path.push({ id, role: "user", kind: "text", text: "How is it going?", at: NOW } as unknown as WireMessage);

  it("wakes the dog once for commands a restart cut off, telling it they may not have finished", async () => {
    const { jobs, lines, turns, wake } = setup();
    cutOff(jobs, "aaaa0001");
    cutOff(jobs, "aaaa0002");
    expect(wake.deliver()).toEqual(["t1"]);
    await flush();
    expect(turns).toHaveLength(1);
    expect(turns[0]!.prompt).toContain('`pnpm test` had not reported finishing when your cloud computer restarted, so it may have run partly or fully (run_id "aaaa0001").');
    expect(turns[0]!.prompt).toContain('(run_id "aaaa0002")');
    expect(turns[0]!.prompt).toContain("tell them plainly that it was cut off");
    expect(turns[0]!.prompt).toContain("and what it may already have sent or changed outside the computer, before starting anything again");
    expect(turns[0]!.prompt).toContain("do not run it the same way again");
    expect(turns[0]!.prompt).not.toContain("Read its result");
    expect(turns[0]!.prompt).not.toContain("Read the result");
    expect(lines()).toEqual(["recovery: Scout's computer restarted during its 2 commands (“pnpm test”, “pnpm test”), so it is carrying on."]);
    expect(jobs.unannounced()).toEqual([]);
  });

  it("wakes for a restart only once per message from the person, then says so once, keeps the ending and hands it over after their next message", async () => {
    const { jobs, lines, turns, wake, path } = setup();
    cutOff(jobs, "c0000001");
    wake.deliver(); await flush();
    cutOff(jobs, "c0000002");
    for (let check = 0; check < 3; check += 1) { wake.deliver(); await flush(); }
    expect(turns).toHaveLength(1);
    expect(lines()).toEqual([
      "recovery: Scout's computer restarted during its command “pnpm test”, so it is carrying on.",
      "notice: Scout's computer restarted during its command “pnpm test”. Scout was not woken for it.",
    ]);
    expect(jobs.unannounced().map((ending) => ending.id)).toEqual(["c0000002"]);
    person(path, "user-2");
    expect(wake.deliver()).toEqual(["t1"]);
    await flush();
    expect(turns[1]!.prompt).toContain('(run_id "c0000002")');
    expect(jobs.unannounced()).toEqual([]);
  });

  it("keeps a cut-off ending when both wake-ups are spent, while a command that finished is dropped as before", async () => {
    const { jobs, lines, turns, wake } = setup();
    for (const id of ["c0000001", "c0000002"]) { ended(jobs, id); wake.deliver(); await flush(); }
    ended(jobs, "c0000003");
    cutOff(jobs, "c0000004");
    wake.deliver(); await flush();
    wake.deliver(); await flush();
    expect(turns).toHaveLength(2);
    expect(lines().slice(2)).toEqual([
      "notice: Scout's command “pnpm test” finished. Scout was not woken for it.",
      "notice: Scout's computer restarted during its command “pnpm test”. Scout was not woken for it.",
    ]);
    expect(jobs.unannounced().map((ending) => ending.id)).toEqual(["c0000004"]);
  });

  it("says a failed or cut-off ending of a finished teammate request, and wakes only for the other command", async () => {
    const { jobs, lines, turns, wake, finishedRequest } = setup();
    finishedRequest("c0000001", "c0000002", "c0000003");
    ended(jobs, "c0000001");
    ended(jobs, "c0000002", "failed");
    cutOff(jobs, "c0000003");
    for (let check = 0; check < 3; check += 1) { wake.deliver(); await flush(); }
    expect(turns).toHaveLength(0);
    expect(lines()).toEqual([
      "notice: Scout's command “pnpm test” failed. Scout was not woken for it.",
      "notice: Scout's computer restarted during its command “pnpm test”. Scout was not woken for it.",
    ]);
    expect(jobs.unannounced().map((ending) => ending.id)).toEqual(["c0000001", "c0000003"]);
    ended(jobs, "c0000004");
    expect(wake.deliver()).toEqual(["t1"]);
    await flush();
    expect(turns[0]!.prompt).toContain('run_id "c0000004"');
    expect(turns[0]!.prompt).not.toContain("c0000001");
    expect(turns[0]!.prompt).not.toContain("c0000003");
    expect(jobs.unannounced().map((ending) => ending.id)).toEqual(["c0000001", "c0000003"]);
  });

  it("still wakes for a command that finished after a restart wake, and tells the dog about a cut-off one in the same turn", async () => {
    const { jobs, lines, turns, wake } = setup();
    cutOff(jobs, "c0000001");
    wake.deliver(); await flush();
    ended(jobs, "c0000002");
    cutOff(jobs, "c0000003");
    wake.deliver(); await flush();
    expect(turns).toHaveLength(2);
    expect(turns[1]!.prompt).toContain('finished with exit code 0. Read its result with run_on_computer and run_id "c0000002".');
    expect(turns[1]!.prompt).toContain('(run_id "c0000003")');
    expect(lines()[1]).toBe("recovery: Scout's computer restarted and its 2 commands (“pnpm test”, “pnpm test”) ended, so it is carrying on.");
    expect(jobs.unannounced()).toEqual([]);
  });

  it("counts wake-ups from the person's own last message, not from a teammate, routine or webhook line", async () => {
    const { jobs, turns, wake, path } = setup();
    ended(jobs, "c0000001"); wake.deliver(); await flush();
    path.push({ id: "mate", role: "user", kind: "text", text: "From a teammate", from: { botId: "b", name: "Biscuit", color: "x" }, at: 0 } as unknown as WireMessage);
    path.push({ id: "hook", role: "user", kind: "text", text: "Webhook", webhookPost: true, at: 0 } as unknown as WireMessage);
    ended(jobs, "c0000002"); wake.deliver(); await flush();
    ended(jobs, "c0000003"); wake.deliver(); await flush();
    expect(turns).toHaveLength(2);
  });

  it("words", () => {
    const one = { ...job("aaaa0001"), end: { how: "finished" as const, exitCode: 0, at: 5 } };
    expect(jobWakeLine("Scout", [one])).toBe("Scout's command “pnpm test” finished, so it is carrying on.");
    expect(jobWakePrompt([one])).toContain("`pnpm test` finished with exit code 0");
    expect(jobWakePrompt([one])).toMatch(/when it changes nothing for them, end your turn without writing to them\.\]$/);
  });
});

describe("handing a job's ending into the dog's running turn", () => {
  function running(outcomes: SteerOutcome[] = ["steered"], over: Partial<JobWakeHost> = {}) {
    const steers: Array<{ prompt: string; onRead: () => void }> = [];
    const logs: string[] = [];
    let turn: string | null = "turn-1";
    const made = setup({
      turn: () => turn,
      steer: (_botId, _threadId, prompt, onRead) => { steers.push({ prompt, onRead }); return Promise.resolve(outcomes[Math.min(steers.length - 1, outcomes.length - 1)]!); },
      log: (line) => logs.push(line),
      ...over,
    });
    made.busy(true);
    return { ...made, steers, logs, setTurn: (value: string | null) => { turn = value; } };
  }

  it("hands a finished command into the running turn, and the ending goes once the engine reads it", async () => {
    const { jobs, steers, turns, lines, wake } = running();
    ended(jobs, "aaaa0001");
    wake.deliver(); await flush();
    expect(turns).toEqual([]);
    expect(steers).toHaveLength(1);
    expect(steers[0]!.prompt).toContain('run_id "aaaa0001"');
    expect(steers[0]!.prompt).toContain("ended while you were working");
    expect(jobs.unannounced()).toHaveLength(1);
    steers[0]!.onRead();
    expect(jobs.unannounced()).toEqual([]);
    expect(lines()).toEqual([]);
  });

  it("hands in an ending older than 30 minutes too, and never logs it as stale", async () => {
    const { jobs, steers, logs, wake } = running();
    ended(jobs, "aaaa0001", "finished", "t1", NOW - 3 * 60 * 60_000);
    wake.deliver(); await flush();
    expect(steers).toHaveLength(1);
    steers[0]!.onRead();
    expect(jobs.unannounced()).toEqual([]);
    expect(logs.some((line) => line.includes("not woken"))).toBe(false);
  });

  it("hands each ending into a turn once, and again into the next turn if the first never read it", async () => {
    const { jobs, steers, wake, setTurn } = running();
    ended(jobs, "aaaa0001");
    wake.deliver(); await flush();
    wake.deliver(); await flush();
    expect(steers).toHaveLength(1);
    setTurn("turn-2");
    wake.deliver(); await flush();
    expect(steers).toHaveLength(2);
  });

  it("tries again on the next check when the engine refused it", async () => {
    const { jobs, steers, wake } = running(["refused", "steered"]);
    ended(jobs, "aaaa0001");
    wake.deliver(); await flush();
    wake.deliver(); await flush();
    expect(steers).toHaveLength(2);
  });

  it("wakes the dog as before once its turn has ended unread", async () => {
    const { jobs, steers, turns, wake, busy, setTurn } = running();
    ended(jobs, "aaaa0001");
    wake.deliver(); await flush();
    expect(steers).toHaveLength(1);
    setTurn(null);
    busy(false);
    expect(wake.deliver()).toEqual(["t1"]);
    await flush();
    expect(turns).toHaveLength(1);
    expect(jobs.unannounced()).toEqual([]);
  });

  it("hands a cut-off command into the running turn, asking the dog to correct what it told the person", async () => {
    const { jobs, steers, lines, wake } = running();
    jobs.started({ ...job("aaaa0001"), durable: true });
    jobs.finished("aaaa0001", { how: "lost", restarted: true, at: NOW - 1_000 });
    wake.deliver(); await flush();
    expect(steers[0]!.prompt).toContain('had not reported finishing when your cloud computer restarted, so it may have run partly or fully (run_id "aaaa0001")');
    expect(steers[0]!.prompt).toContain("If you told the person it was still running, correct that");
    expect(steers[0]!.prompt).not.toContain("Read its result");
    steers[0]!.onRead();
    expect(jobs.unannounced()).toEqual([]);
    expect(lines()).toEqual(["notice: Scout's computer restarted during its command “pnpm test”."]);
  });

  it("waits as before when the running turn cannot take a note", async () => {
    const { jobs, turns, wake } = running(["steered"], { steer: () => null });
    ended(jobs, "aaaa0001");
    expect(wake.deliver()).toEqual([]);
    await flush();
    expect(turns).toEqual([]);
    expect(jobs.unannounced()).toHaveLength(1);
  });

  it("words", () => {
    const one = { ...job("aaaa0001"), end: { how: "failed" as const, exitCode: 2, at: 5 } };
    expect(jobSteerPrompt([one])).toContain("`pnpm test` failed with exit code 2");
    expect(jobSteerPrompt([one])).toMatch(/Do not write to the person just because of this note\.\]$/);
  });
});
