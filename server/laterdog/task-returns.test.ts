import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { startTasks, startTasksInput, type TaskStarter } from "./dog-tasks.ts";
import { markedRead } from "./read-text.ts";
import { installTaskReturns, TASK_QUIET_MS, TASK_RETURN_DEADLINE_MS, TASK_RETURN_SETTLE_MS, type ChatMessage } from "./task-returns.ts";
import { CUT_REPORT_NOTE, REPORT_RETRY_MS, REPORT_UNHEARD_MS } from "./report-delivery.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function home(start = 1_000, held?: (startedAt: number) => boolean) {
  const dir = mkdtempSync(join(tmpdir(), "ldtask-returns-"));
  dirs.push(dir);
  let clock = start;
  const chats = new Map<string, ChatMessage[]>();
  const busy = new Set<string>();
  const waiting = new Set<string>();
  const stopped = new Set<string>();
  const helping = new Set<string>();
  const deleted = new Set<string>();
  const refusals: Error[] = [];
  const resumed: { botId: string; parentThreadId: string; text: string; line: string | undefined; settled: (ran?: boolean) => void; failed: (message: string) => void }[] = [];
  const later: Array<() => void> = [];
  const watchers: Array<() => void> = [];
  const deps = {
    file: join(dir, "task-returns.json"),
    messages: (threadId: string) => chats.get(threadId) ?? [],
    busy: (_botId: string, threadId: string) => busy.has(threadId),
    waiting: (threadId: string) => waiting.has(threadId),
    helping: (threadId: string) => helping.has(threadId),
    exists: (_botId: string, threadId: string) => !deleted.has(threadId),
    stopped: (threadId: string) => stopped.has(threadId),
    dogExists: (botId: string) => botId !== "gone",
    ...(held ? { held } : {}),
    resume: async (botId: string, parentThreadId: string, text: string, line: string | undefined, settled: (ran?: boolean) => void, failed: (message: string) => void) => {
      resumed.push({ botId, parentThreadId, text, line, settled, failed });
      const refusal = refusals.shift();
      if (refusal) throw refusal;
    },
    now: () => clock,
    every: (run: () => void) => { watchers.push(run); return { stop: () => {} }; },
    after: (run: () => void) => { later.push(run); },
  };
  const returns = installTaskReturns(deps);
  const starter: TaskStarter = {
    open: (title) => { const threadId = `task-${title}`; chats.set(threadId, [{ role: "user", kind: "text", text: title, at: clock }]); busy.add(threadId); return threadId; },
    run: async (threadId, _instruction, onSettled) => { settlers.set(threadId, onSettled ?? (() => {})); },
  };
  const settlers = new Map<string, () => void>();
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
  const say = (threadId: string, row: Omit<ChatMessage, "role" | "at">) => { clock += 5_000; chats.get(threadId)!.push({ role: "bot", at: clock, ...row }); };
  const end = async (threadId: string) => {
    busy.delete(threadId);
    settlers.get(threadId)!();
    for (const run of later.splice(0)) run();
    await flush();
  };
  const finish = async (threadId: string, text: string) => {
    say(threadId, { kind: "text", text, turnTerminal: true, turnSucceeded: true });
    await end(threadId);
  };
  const failTurn = async (threadId: string, opening: string, why: string) => {
    say(threadId, { kind: "text", text: opening, turnTerminal: true, turnSucceeded: false });
    say(threadId, { kind: "activity", tool: { name: `error: ${why}`, ok: false } });
    await end(threadId);
  };
  return {
    returns, starter, finish, failTurn, say, end, resumed, busy, waiting, stopped, helping, deleted, refusals, chats, deps, flush,
    tick: (ms: number) => { clock += ms; },
    watch: async () => { watchers.forEach((run) => run()); await flush(); },
    drain: async () => { for (const run of later.splice(0)) run(); await flush(); },
    states: () => Object.fromEntries(returns.list().map((record) => [record.threadId, record.state])),
  };
}

const dog = { id: "dog-olive", name: "Olive" };

it("leaves tasks from before a safe-mode start as they were, still returns a new one, and returns the old ones after a normal start", async () => {
  const h = home(10_000, (startedAt) => startedAt < 10_000);
  const left = (threadId: string, fields: object) => ({ botId: dog.id, parentThreadId: "before", threadId, title: threadId, startedAt: 1_000, state: "running", ...fields });
  const saved = [left("done-before", { state: "done", reply: "Found two." }), left("cut-off", {})];
  writeFileSync(h.deps.file, JSON.stringify(saved));
  for (let pass = 0; pass < 3; pass += 1) { await h.watch(); h.tick(TASK_QUIET_MS + 1); }
  h.returns.settled("cut-off");
  await h.drain();
  expect(h.resumed).toEqual([]);
  expect(h.returns.list()).toEqual(saved);

  await startTasks(h.starter, dog, "lead", startTasksInput.parse({ tasks: [{ title: "flights", instruction: "Find flights." }] }), h.deps.now(), h.returns);
  await h.finish("task-flights", "Friday.");
  expect(h.resumed.map((turn) => turn.parentThreadId)).toEqual(["lead"]);
  h.resumed[0]!.settled(true);

  const next = installTaskReturns({ ...h.deps, held: () => false, every: () => ({ stop: () => {} }) });
  next.watch();
  await h.flush();
  h.resumed[1]!.settled(true);
  h.tick(TASK_QUIET_MS + 1);
  next.watch();
  await h.flush();
  expect(h.resumed.map((turn) => turn.parentThreadId)).toEqual(["lead", "before", "before"]);
  expect(Object.fromEntries(next.list().map((record) => [record.threadId, record.state]))).toMatchObject({ "done-before": "done", "cut-off": "failed" });
});

it("passes each task's result back into the chat that started it, as soon as that chat is free, the way a swarm gathers its parts", async () => {
  const h = home();
  const result = await startTasks(h.starter, dog, "lead", startTasksInput.parse({ tasks: [{ title: "flights", instruction: "Find flights." }, { title: "hotel", instruction: "Find a hotel." }] }), 1_000, h.returns);
  expect(result.started).toHaveLength(2);
  h.busy.add("lead");
  await h.finish("task-flights", "Two flights on Friday, both under $400.");
  expect(h.resumed).toEqual([]);
  h.busy.delete("lead");
  await h.watch();
  expect(h.resumed).toHaveLength(1);
  expect(h.resumed[0]).toMatchObject({ botId: "dog-olive", parentThreadId: "lead", line: "Task “flights” came back, passing it on" });
  const read = markedRead(h.resumed[0]!.text.slice(h.resumed[0]!.text.indexOf("<read_text")));
  expect(read?.source).toBe("your tasks");
  expect(JSON.parse(read!.body)).toEqual([{ title: "flights", state: "done", task: "task-flights", reply: "Two flights on Friday, both under $400." }]);
  h.resumed[0]!.settled(true);
  await h.finish("task-hotel", "Hotel near Shibuya booked on hold.");
  expect(h.resumed).toHaveLength(2);
  expect(h.resumed[1]!.text).toContain("Hotel near Shibuya booked on hold.");
  await h.watch();
  expect(h.resumed).toHaveLength(2);
});

it("passes on tasks that finished while it was passing on an earlier one as soon as that turn ends, without waiting for the watch", async () => {
  const h = home();
  await startTasks(h.starter, dog, "lead", startTasksInput.parse({ tasks: [{ title: "a", instruction: "a" }, { title: "b", instruction: "b" }, { title: "c", instruction: "c" }] }), 1_000, h.returns);
  await h.finish("task-a", "A is done.");
  expect(h.resumed).toHaveLength(1);
  h.busy.add("lead");
  await h.finish("task-b", "B is done.");
  await h.finish("task-c", "C is done.");
  expect(h.resumed).toHaveLength(1);
  h.busy.delete("lead");
  h.resumed[0]!.settled(true);
  await h.drain();
  expect(h.resumed).toHaveLength(2);
  expect(h.resumed[1]!.line).toBe("2 of 2 tasks came back, passing them on");
  expect(h.resumed[1]!.text).toContain("B is done.");
  expect(h.resumed[1]!.text).toContain("C is done.");
});

it("remembers started tasks across a restart and still passes their results back", async () => {
  const h = home();
  await startTasks(h.starter, dog, "lead", startTasksInput.parse({ tasks: [{ title: "report", instruction: "Write it." }] }), 1_000, h.returns);
  const again = installTaskReturns({ ...h.deps, every: () => ({ stop: () => {} }) });
  h.chats.get("task-report")!.push({ role: "bot", kind: "text", text: "The report is done.", at: 9_000, turnTerminal: true, turnSucceeded: true });
  h.busy.delete("task-report");
  again.watch();
  await h.flush();
  expect(h.resumed.map((entry) => entry.parentThreadId)).toEqual(["lead"]);
  expect(h.resumed[0]!.text).toContain("The report is done.");
});

it("says a task stopped without a reply only after it has been quiet a while, and passes nothing back after the person stops the work", async () => {
  const h = home();
  await startTasks(h.starter, dog, "lead", startTasksInput.parse({ tasks: [{ title: "quiet", instruction: "a" }, { title: "stopped", instruction: "b" }] }), 1_000, h.returns);
  h.busy.delete("task-quiet");
  await h.watch();
  expect(h.resumed).toEqual([]);
  h.tick(TASK_QUIET_MS + 1);
  await h.watch();
  expect(h.resumed).toHaveLength(1);
  expect(h.resumed[0]!.text).toContain("it stopped without a reply");
  expect(h.returns.stopFrom("dog-olive", "lead")).toBe(1);
  h.busy.delete("task-stopped");
  h.chats.get("task-stopped")!.push({ role: "bot", kind: "text", text: "late words", at: 99_999_999, turnTerminal: true, turnSucceeded: true });
  await h.watch();
  expect(h.resumed).toHaveLength(1);
});

it("drops only selected task returns and still delivers the unnamed task's result", async () => {
  const h = home();
  await startTasks(h.starter, dog, "lead", startTasksInput.parse({ tasks: [{ title: "draft", instruction: "a" }, { title: "report", instruction: "b" }] }), 1_000, h.returns);
  expect(h.returns.stopFrom("dog-olive", "lead", ["task-draft"])).toBe(1);
  expect(h.returns.list().find((record) => record.threadId === "task-draft")?.state).toBe("dropped");
  expect(h.returns.list().find((record) => record.threadId === "task-report")?.state).toBe("running");
  await h.finish("task-report", "The report is ready.");
  expect(h.resumed).toHaveLength(1);
  expect(h.resumed[0]!.text).toContain("The report is ready.");
  expect(h.resumed[0]!.text).not.toContain('"title":"draft"');
});

it("drops a task that could not start, so nothing waits on it", async () => {
  const h = home();
  const failing: TaskStarter = { open: h.starter.open, run: async () => { throw new Error("no room"); } };
  const result = await startTasks(failing, dog, "lead", startTasksInput.parse({ tasks: [{ title: "x", instruction: "y" }] }), 1_000, h.returns);
  expect(result.failed).toHaveLength(1);
  expect(h.returns.list()).toEqual([]);
  expect(TASK_RETURN_SETTLE_MS.length).toBeGreaterThan(0);
});

const one = async (h: ReturnType<typeof home>, title = "flights") =>
  startTasks(h.starter, dog, "lead", startTasksInput.parse({ tasks: [{ title, instruction: "Find flights." }] }), h.deps.now(), h.returns);

const bodies = (text: string) => JSON.parse(markedRead(text.slice(text.indexOf("<read_text")))!.body) as { state: string; reply: string }[];

it("does not take the opening line of a failed turn as the result, and fails the task with the turn's reason", async () => {
  const h = home();
  await one(h);
  await h.failTurn("task-flights", "Checking now.", "the engine lost its connection");
  await h.watch();
  expect(h.states()).toEqual({ "task-flights": "running" });
  expect(h.resumed).toEqual([]);
  h.tick(TASK_QUIET_MS + 1);
  await h.watch();
  expect(h.states()).toEqual({ "task-flights": "failed" });
  expect(bodies(h.resumed[0]!.text)).toMatchObject([{ state: "failed", reply: "the engine lost its connection" }]);
});

it("does not count a line said before the turn ended, or a turn that was stopped, as a finished task", async () => {
  const h = home();
  await one(h);
  h.say("task-flights", { kind: "text", text: "Checking now." });
  h.busy.delete("task-flights");
  await h.watch();
  expect(h.states()).toEqual({ "task-flights": "running" });
  h.say("task-flights", { kind: "activity", tool: { name: "notice: Stopped", ok: true } });
  h.tick(TASK_QUIET_MS + 1);
  await h.watch();
  h.tick(TASK_QUIET_MS + 1);
  await h.watch();
  expect(h.states()).toEqual({ "task-flights": "failed" });
  expect(bodies(h.resumed[0]!.text)).toMatchObject([{ reply: "it was stopped before it finished" }]);
});

it("takes the final reply of a later turn that succeeded", async () => {
  const h = home();
  await one(h);
  await h.failTurn("task-flights", "Checking now.", "usage ran out");
  h.busy.add("task-flights");
  await h.watch();
  await h.finish("task-flights", "Two flights on Friday.");
  expect(h.states()).toEqual({ "task-flights": "done" });
  expect(bodies(h.resumed[0]!.text)).toMatchObject([{ state: "done", reply: "Two flights on Friday." }]);
});

it("leaves a task that waits for a usage reset or a sign-in running, and does not count the wait against its two hours", async () => {
  const h = home();
  await one(h);
  h.waiting.add("task-flights");
  await h.failTurn("task-flights", "Checking now.", "usage ran out");
  for (let pass = 0; pass < 3; pass += 1) { h.tick(TASK_RETURN_DEADLINE_MS); await h.watch(); }
  expect(h.states()).toEqual({ "task-flights": "running" });
  expect(h.resumed).toEqual([]);
  h.waiting.delete("task-flights");
  h.busy.add("task-flights");
  await h.watch();
  expect(h.states()).toEqual({ "task-flights": "running" });
  h.tick(TASK_RETURN_DEADLINE_MS);
  await h.watch();
  expect(h.states()).toEqual({ "task-flights": "late" });
});

it("holds results while the chat that started the task waits for usage, and hands them over once it is free", async () => {
  const h = home();
  await one(h);
  h.waiting.add("lead");
  await h.finish("task-flights", "Friday.");
  await h.watch();
  expect(h.resumed).toEqual([]);
  expect(h.returns.list()[0]!.returnedAt).toBeUndefined();
  h.waiting.delete("lead");
  await h.watch();
  expect(h.resumed).toHaveLength(1);
  h.resumed[0]!.settled(true);
  expect(h.returns.list()[0]!.returnedAt).toBeDefined();
});

it("marks results returned only once the report turn starts, and tries again when starting it fails", async () => {
  const h = home();
  await one(h);
  h.refusals.push(new Error("the engine is not ready"));
  await h.finish("task-flights", "Friday.");
  expect(h.resumed).toHaveLength(1);
  expect(h.returns.list()[0]!.returnedAt).toBeUndefined();
  await h.watch();
  expect(h.resumed).toHaveLength(1);
  h.tick(REPORT_RETRY_MS[0]!);
  await h.watch();
  expect(h.resumed).toHaveLength(2);
  expect(h.resumed.map((turn) => turn.line)).toEqual(["Task “flights” came back, passing it on", undefined]);
  expect(h.returns.list()[0]!.returnedAt).toBeUndefined();

  h.resumed[1]!.failed("the engine would not start");
  expect(h.returns.list()[0]!.returnedAt).toBeUndefined();
  h.tick(REPORT_RETRY_MS[1]!);
  await h.watch();
  expect(h.resumed).toHaveLength(3);
  h.resumed[2]!.settled(true);
  expect(h.returns.list()[0]!.returnedAt).toBeDefined();
});

it("tries a chat that was busy at the last moment again at once, and leaves alone a report turn the person stopped", async () => {
  const h = home();
  await one(h);
  h.refusals.push(Object.assign(new Error("thread is busy"), { status: 409, code: "thread_busy" }));
  await h.finish("task-flights", "Friday.");
  await h.watch();
  expect(h.resumed).toHaveLength(2);
  h.stopped.add("lead");
  h.resumed[1]!.failed("turn stopped");
  h.tick(REPORT_RETRY_MS.at(-1)!);
  await h.watch();
  expect(h.resumed).toHaveLength(2);
  expect(h.returns.list()[0]!.returnedAt).toBeDefined();
});

const afterRetry = async (h: ReturnType<typeof home>) => {
  h.tick(REPORT_RETRY_MS.at(-1)!);
  await h.watch();
};

const returned = (h: ReturnType<typeof home>) => h.returns.list()[0]!.returnedAt !== undefined;

const sent = async (h = home()) => {
  await one(h);
  h.chats.set("lead", []);
  await h.finish("task-flights", "Friday.");
  return h;
};

it("keeps the results until the report turn runs, and sends them again when the engine could not run it", async () => {
  const h = await sent();
  await h.watch();
  expect(returned(h)).toBe(false);
  h.resumed[0]!.settled(false);
  await h.watch();
  expect(h.resumed).toHaveLength(1);
  await afterRetry(h);
  expect(h.resumed).toHaveLength(2);
  expect(h.resumed[1]!.text).toContain("Friday.");
  h.resumed[1]!.settled(true);
  expect(returned(h)).toBe(true);
  await afterRetry(h);
  expect(h.resumed).toHaveLength(2);
});

it("counts the results passed on once the dog answers, even when that turn then fails", async () => {
  const h = await sent();
  h.say("lead", { kind: "text", text: "Your flight is Friday." });
  await h.watch();
  expect(returned(h)).toBe(true);
  h.resumed[0]!.settled(false);
  await afterRetry(h);
  expect(h.resumed).toHaveLength(1);
});

it("sends the results again after a restart that cut the report turn before it answered, and not after it answered", async () => {
  for (const answered of [false, true]) {
    const h = await sent();
    if (answered) h.say("lead", { kind: "text", text: "Your flight is Friday." });
    const next = installTaskReturns({ ...h.deps, every: () => ({ stop: () => {} }) });
    next.watch();
    await h.flush();
    expect(h.resumed).toHaveLength(answered ? 1 : 2);
    expect(next.list()[0]!.returnedAt !== undefined).toBe(answered);
  }
});

it("passes the results on again after a release cut the turn passing them on, even one that had started writing, and says it may be partly told", async () => {
  let cutting = false;
  const h = home();
  const released = { ...h.deps, cut: () => cutting, every: () => ({ stop: () => {} }) };
  const first = installTaskReturns(released);
  await startTasks(h.starter, dog, "lead", startTasksInput.parse({ tasks: [{ title: "flights", instruction: "Find flights." }] }), h.deps.now(), first);
  h.chats.set("lead", []);
  h.say("task-flights", { kind: "text", text: "Friday.", turnTerminal: true, turnSucceeded: true });
  h.busy.delete("task-flights");
  const pass = async (returns: typeof first) => { returns.watch(); await h.flush(); };
  await pass(first);
  expect(h.resumed).toHaveLength(1);
  h.say("lead", { kind: "text", text: "Let me put that together.", turnId: "pass-on" });
  await pass(first);
  expect(first.list()[0]!.returnedAt).toBeUndefined();
  cutting = true;
  h.resumed[0]!.settled(false);
  await h.drain();
  await pass(first);
  expect(h.resumed).toHaveLength(1);

  cutting = false;
  const next = installTaskReturns(released);
  await pass(next);
  expect(h.resumed).toHaveLength(2);
  expect(h.resumed[1]!.text).toBe(CUT_REPORT_NOTE + h.resumed[0]!.text);
  expect(h.resumed[1]!.line).toBeUndefined();
  h.resumed[1]!.settled(true);
  h.tick(REPORT_RETRY_MS.at(-1)!);
  await pass(next);
  expect(h.resumed).toHaveLength(2);
  expect(next.list()[0]!.returnedAt).toBeDefined();
});

it("sends the results again when the report turn never ran, such as when a new message replaced it", async () => {
  const h = await sent();
  h.chats.get("lead")!.push({ role: "user", kind: "text", text: "Something else first.", at: h.deps.now() + 1 });
  h.say("lead", { kind: "text", text: "Sure, that first." });
  await h.watch();
  expect(returned(h)).toBe(false);
  h.tick(REPORT_UNHEARD_MS);
  await h.watch();
  await afterRetry(h);
  expect(h.resumed).toHaveLength(2);
});

it("counts a later rerun of a failed report turn that succeeds, so the results are not sent twice", async () => {
  const h = await sent();
  h.resumed[0]!.settled(false);
  h.resumed[0]!.settled(true);
  expect(returned(h)).toBe(true);
  await afterRetry(h);
  expect(h.resumed).toHaveLength(1);
});

it("fails a waiting task whose chat was deleted instead of waiting for it for ever", async () => {
  const h = home();
  await one(h);
  h.waiting.add("task-flights");
  await h.failTurn("task-flights", "Checking now.", "usage ran out");
  await h.watch();
  expect(h.states()).toEqual({ "task-flights": "running" });
  h.deleted.add("task-flights");
  await h.watch();
  expect(h.states()).toEqual({ "task-flights": "failed" });
  expect(bodies(h.resumed[0]!.text)).toMatchObject([{ state: "failed", reply: "it was deleted" }]);
});

it("does not count a task done while its background helper still works", async () => {
  const h = home();
  await one(h);
  h.helping.add("task-flights");
  await h.finish("task-flights", "On it.");
  for (let pass = 0; pass < 3; pass += 1) { h.tick(TASK_QUIET_MS + 1); await h.watch(); }
  expect(h.states()).toEqual({ "task-flights": "running" });
  expect(h.resumed).toEqual([]);
  h.say("task-flights", { kind: "text", text: "Two flights on Friday.", turnTerminal: true, turnSucceeded: true });
  h.helping.delete("task-flights");
  await h.watch();
  expect(bodies(h.resumed[0]!.text)).toMatchObject([{ state: "done", reply: "Two flights on Friday." }]);
});
