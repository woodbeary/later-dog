import { describe, expect, it } from "vitest";
import { createStopAllRoute, personLines, STOP_ALL_PATH, stopChildren, stopReportWords, type ChildStopHost, type ChildTask, type JobsStopped, type StopReport } from "./stop-children.ts";
import type { StoppedSwarm } from "./swarm.ts";

const swarm = (threads: string[], extra: Partial<StoppedSwarm> = {}): StoppedSwarm =>
  ({ id: "s1", goal: "check every page", total: 10, done: 3, stopped: threads.length, unstarted: 10 - 3 - threads.length, threads, ...extra });

function host(input: { swarms?: StoppedSwarm[]; tasks?: ChildTask[]; jobs?: Record<string, JobsStopped>; failTurn?: string[]; teammates?: { name: string; running: boolean }[]; liveJobs?: Record<string, string[]>; openSwarms?: { goal: string; threads: string[] }[] } = {}) {
  const stoppedTurns: string[] = [];
  const jobCalls: string[] = [];
  const notes: Array<[string, string]> = [];
  const changed: string[] = [];
  const teammateCalls: Array<[string, string]> = [];
  const jobScopes: Array<[string, string | undefined]> = [];
  const taskReturns: Array<readonly string[] | undefined> = [];
  const swarmScopes: Array<readonly string[] | undefined> = [];
  const teammateScopes: Array<readonly string[] | undefined> = [];
  const matches = (name: string, only?: readonly string[]) => only === undefined || only.some((value) => value.toLowerCase() === name.toLowerCase());
  const value: ChildStopHost = {
    swarms: () => input.openSwarms ?? (input.swarms ?? []).map(({ goal, threads }) => ({ goal, threads })),
    jobs: (threadId) => input.liveJobs?.[threadId] ?? [],
    teammates: () => input.teammates ?? [],
    stopTaskReturns: (_bot, _thread, only) => { taskReturns.push(only); },
    stopSwarms: (_bot, _thread, only) => { swarmScopes.push(only); return (input.swarms ?? []).filter((swarm) => matches(swarm.goal, only)); },
    childTasks: () => input.tasks ?? [],
    stopTurn: async (_bot, threadId) => {
      if (input.failTurn?.includes(threadId)) throw new Error("unreachable");
      stoppedTurns.push(threadId);
    },
    stopJobs: async (threadId, only) => {
      jobCalls.push(threadId); jobScopes.push([threadId, only]);
      const result = input.jobs?.[threadId] ?? { stopped: input.liveJobs?.[threadId] ?? [], partly: [], left: [] };
      return { stopped: result.stopped.filter((id) => only === undefined || id === only), partly: result.partly.filter((id) => only === undefined || id === only), left: result.left.filter((id) => only === undefined || id === only) };
    },
    stopTeammates: (threadId, byName, only) => { teammateCalls.push([threadId, byName]); teammateScopes.push(only); return (input.teammates ?? []).filter((mate) => matches(mate.name, only)); },
    changed: (threadId) => { changed.push(threadId); },
    note: (threadId, line) => { notes.push([threadId, line]); },
    log: () => undefined,
  };
  return { value, stoppedTurns, jobCalls, notes, changed, teammateCalls, jobScopes, taskReturns, swarmScopes, teammateScopes };
}

const dog = { id: "dog", name: "Olive" };
const task = (threadId: string, title: string, busy = true, personWrote = false): ChildTask => ({ threadId, title, busy, personWrote });

describe("stopChildren", () => {
  it("on the person's Stop ends the chat's swarm parts, the busy tasks it started and their commands, and says so in the chat", async () => {
    const h = host({
      swarms: [swarm(["p1", "p2"])],
      tasks: [task("p1", "Page 1"), task("p2", "Page 2"), task("t1", "Draft the email"), task("t2", "Idle task", false), task("t3", "Mine now", true, true)],
      jobs: { lead: { stopped: ["j1"], partly: [], left: [] }, t1: { stopped: [], partly: ["j2"], left: [] } },
    });
    const report = await stopChildren(h.value, dog, "lead", "person");
    expect(h.stoppedTurns.sort()).toEqual(["p1", "p2", "t1"]);
    expect(h.jobCalls.sort()).toEqual(["lead", "p1", "p2", "t1"]);
    expect(h.teammateCalls).toEqual([]);
    expect(report.tasks).toEqual(["Draft the email"]);
    expect(report.kept).toEqual(["Mine now"]);
    expect(report.jobs).toEqual({ stopped: ["j1"], partly: ["j2"], left: [] });
    expect(h.notes).toEqual([
      ["lead", "Stopped the swarm for “check every page” (3 of 10 parts done, 2 stopped while working, 5 never started)"],
      ["lead", "Stopped the task this chat started: “Draft the email”"],
      ["lead", "Left running “Mine now”, where you wrote yourself; stop it there"],
    ]);
    expect(h.changed).toEqual(["lead"]);
  });

  it("stops a swarm part even when the person wrote in it, and never stops the chat itself", async () => {
    const h = host({ swarms: [swarm(["p1"])], tasks: [task("p1", "Page 1", true, true), task("lead", "lead")] });
    await stopChildren(h.value, dog, "lead", "person");
    expect(h.stoppedTurns).toEqual(["p1"]);
  });

  it("also stops the tasks that wait for a usage reset, and leaves the ones the person wrote in", async () => {
    const h = host({ tasks: [{ ...task("t1", "Draft the email", false), waiting: true }, { ...task("t2", "Mine now", false, true), waiting: true }] });
    const report = await stopChildren(h.value, dog, "lead", "dog");
    expect(h.stoppedTurns).toEqual(["t1"]);
    expect(report.tasks).toEqual(["Draft the email"]);
    expect(report.kept).toEqual(["Mine now"]);
  });

  it("does nothing and writes nothing when the chat started nothing that still runs", async () => {
    const h = host({ tasks: [task("t1", "Done already", false)] });
    const report = await stopChildren(h.value, dog, "lead", "person");
    expect(h.stoppedTurns).toEqual([]);
    expect(h.notes).toEqual([]);
    expect(h.changed).toEqual([]);
    expect(stopReportWords(report)).toBe("Nothing you started was still running. Tell the person in a sentence what stopped and what did not.");
  });

  it("names a part it could not reach instead of claiming it stopped", async () => {
    const h = host({ swarms: [swarm(["p1", "p2"])], tasks: [task("p1", "Page 1"), task("p2", "Page 2")], failTurn: ["p2"] });
    const report = await stopChildren(h.value, dog, "lead", "person");
    expect(report.unreachable).toEqual(["Page 2"]);
    expect(h.notes.at(-1)).toEqual(["lead", "Could not reach “Page 2” to stop it; press Stop there"]);
  });

  it("for the dog's stop_all also ends work handed to other dogs and reports everything, writing no chat lines", async () => {
    const h = host({
      swarms: [swarm(["p1"], { total: 4, done: 1, stopped: 1, unstarted: 2 })],
      tasks: [task("p1", "Page 1"), task("t1", "Draft")],
      jobs: { lead: { stopped: ["j1"], partly: [], left: ["j9"] } },
      teammates: [{ name: "Basil", running: true }, { name: "Clover", running: false }],
    });
    const report = await stopChildren(h.value, dog, "lead", "dog");
    expect(h.teammateCalls).toEqual([["lead", "Olive"]]);
    expect(h.notes).toEqual([]);
    expect(stopReportWords(report)).toBe(
      "Stopped the swarm for “check every page” (1 of 4 parts done, 1 stopped while working, 2 never started); 1 task “Draft”; 1 command on a computer; work you handed to Basil; requests to Clover that had not started. " +
      "Not stopped: 1 command on a computer could not be stopped and may still be running. Tell the person in a sentence what stopped and what did not.",
    );
  });

  it("stops only exact task titles and leaves unrelated swarms, commands and teammates running", async () => {
    const h = host({ swarms: [swarm(["p1"])], tasks: [task("p1", "Page 1"), task("t1", "Draft"), task("t2", "Draft later"), task("t3", "Mine now", true, true)], liveJobs: { lead: ["RUN-1"], t1: ["RUN-2"], t2: ["RUN-3"] }, teammates: [{ name: "Basil", running: true }] });
    const report = await stopChildren(h.value, dog, "lead", "dog", ["dRaFt"]);
    expect(h.stoppedTurns).toEqual(["t1"]);
    expect(h.jobScopes).toEqual([["t1", undefined]]);
    expect(h.taskReturns).toEqual([["t1"]]);
    expect(report.tasks).toEqual(["Draft"]);
    const text = stopReportWords(report);
    for (const name of ["check every page", "Draft later", "Mine now", "RUN-1", "RUN-3", "Basil"]) expect(text).toContain(name);
    expect(text).toContain("Still running or queued:");
    expect(text).not.toContain("Nothing you started was still running");
    expect(h.notes).toEqual([]);
  });

  it("stops a selected swarm and its commands without stopping another swarm or ordinary task", async () => {
    const h = host({ swarms: [swarm(["p1"]), swarm(["p2"], { id: "s2", goal: "check every image" })], tasks: [task("p1", "Page 1"), task("p2", "Image 1"), task("t1", "Draft")], liveJobs: { lead: ["run-1"], p1: ["run-2"], p2: ["run-3"] } });
    const report = await stopChildren(h.value, dog, "lead", "dog", ["CHECK EVERY PAGE"]);
    expect(h.stoppedTurns).toEqual(["p1"]);
    expect(h.jobScopes).toEqual([["p1", undefined]]);
    expect(report.swarms.map((item) => item.goal)).toEqual(["check every page"]);
    expect(report.tasks).toEqual([]);
    expect(stopReportWords(report)).toContain("check every image");
    expect(stopReportWords(report)).toContain("Draft");
  });

  it("also stops a selected swarm's command after its part's engine has settled", async () => {
    const h = host({ swarms: [swarm([], { done: 2, stopped: 0, unstarted: 0 })], openSwarms: [{ goal: "check every page", threads: ["p1"] }], tasks: [task("p1", "Page 1", false), task("t1", "Draft")], liveJobs: { p1: ["run-1"], t1: ["run-2"] } });
    const report = await stopChildren(h.value, dog, "lead", "dog", ["check every page"]);
    expect(h.stoppedTurns).toEqual(["p1"]);
    expect(h.jobScopes).toEqual([["p1", undefined]]);
    expect(report.jobs.stopped).toEqual(["run-1"]);
    expect(stopReportWords(report)).toContain("Draft");
    expect(stopReportWords(report)).toContain("run-2");
  });

  it("stops exact run ids in this chat and child tasks without stopping their turns or other commands", async () => {
    const h = host({ tasks: [task("t1", "Draft"), task("t2", "Person's task", true, true)], liveJobs: { lead: ["RUN-A", "RUN-AB"], t1: ["RUN-B", "RUN-BC"], t2: ["RUN-C"] } });
    const report = await stopChildren(h.value, dog, "lead", "dog", ["run-a", "RUN-B", "run-c"]);
    expect(h.stoppedTurns).toEqual([]);
    expect(h.jobScopes).toEqual([["lead", "RUN-A"], ["t1", "RUN-B"]]);
    expect(h.taskReturns).toEqual([]);
    expect(report.jobs.stopped.sort()).toEqual(["RUN-A", "RUN-B"]);
    expect(stopReportWords(report)).toContain("RUN-AB");
    expect(stopReportWords(report)).toContain("RUN-BC");
    expect(stopReportWords(report)).toContain("RUN-C");
  });

  it("matches only a whole teammate name and leaves other work running", async () => {
    const h = host({ tasks: [task("t1", "Draft")], teammates: [{ name: "Basil", running: true }, { name: "Basil two", running: false }], liveJobs: { lead: ["run-1"] } });
    const report = await stopChildren(h.value, dog, "lead", "dog", ["bAsIl"]);
    expect(report.teammates).toEqual([{ name: "Basil", running: true }]);
    expect(h.jobCalls).toEqual([]);
    expect(h.stoppedTurns).toEqual([]);
    expect(stopReportWords(report)).toContain("Basil two");
    expect(stopReportWords(report)).toContain("Draft");
    expect(stopReportWords(report)).toContain("run-1");
  });

  it("a missing exact match cancels nothing and reports what remains", async () => {
    const h = host({ swarms: [swarm(["p1"])], tasks: [task("p1", "Page 1"), task("t1", "Draft")], teammates: [{ name: "Basil", running: true }], liveJobs: { lead: ["run-1"] } });
    const report = await stopChildren(h.value, dog, "lead", "dog", ["check", "Draf", "Basi", "run"]);
    expect(report.swarms).toEqual([]);
    expect(report.tasks).toEqual([]);
    expect(report.teammates).toEqual([]);
    expect(h.stoppedTurns).toEqual([]);
    expect(h.jobCalls).toEqual([]);
    expect(h.taskReturns).toEqual([]);
    expect(h.changed).toEqual([]);
    expect(stopReportWords(report)).toContain("No work matched");
    expect(stopReportWords(report)).toContain("Draft");
  });

  it("keeps the person's Stop broad even when called with a dog-only selector", async () => {
    const h = host({ tasks: [task("t1", "Draft"), task("t2", "Report")] });
    await stopChildren(h.value, dog, "lead", "person", ["Draft"]);
    expect(h.stoppedTurns.sort()).toEqual(["t1", "t2"]);
    expect(h.taskReturns).toEqual([undefined]);
  });

  it("writes plain lines for the person", () => {
    const report: StopReport = { swarms: [], tasks: ["A", "B"], kept: [], unreachable: [], jobs: { stopped: [], partly: [], left: [] }, teammates: [] };
    expect(personLines(report)).toEqual(["Stopped the tasks this chat started: “A”, “B”"]);
  });
});

describe("the stop_all route", () => {
  const ctx = (path: string, capability = true, body: unknown = {}) => {
    const sent: Array<[number, unknown]> = [];
    return {
      sent,
      value: {
        req: {} as never, res: {} as never, url: new URL(`http://x${path}`), path, method: "POST",
        json: ((_res: unknown, status: number, body: unknown) => { sent.push([status, body]); }) as never,
        sender: { id: "dog", name: "Olive" } as never, threadId: "lead", capability, readBody: async () => body,
      },
    };
  };

  it("stops from the calling chat and answers in words the dog passes on", async () => {
    const calls: Array<[string, string]> = [];
    const route = createStopAllRoute({
      active: (capability) => capability === true,
      stop: async (sender, threadId) => { calls.push([sender.id, threadId]); return { swarms: [], tasks: ["Draft"], kept: [], unreachable: [], jobs: { stopped: [], partly: [], left: [] }, teammates: [] }; },
    });
    const ok = ctx(STOP_ALL_PATH);
    await route(ok.value as never);
    expect(calls).toEqual([["dog", "lead"]]);
    expect(ok.sent[0]![0]).toBe(200);
    expect((ok.sent[0]![1] as { text: string }).text).toBe("Stopped 1 task “Draft”. Tell the person in a sentence what stopped and what did not.");
    const expired = ctx(STOP_ALL_PATH, false);
    await route(expired.value as never);
    expect(expired.sent[0]![0]).toBe(401);
    expect(calls).toHaveLength(1);
  });

  it("passes an exact selective scope and refuses every malformed body before stopping anything", async () => {
    const calls: unknown[] = [];
    const report: StopReport = { swarms: [], tasks: [], kept: [], unreachable: [], jobs: { stopped: [], partly: [], left: [] }, teammates: [] };
    const route = createStopAllRoute({ active: () => true, stop: async (_sender, _thread, only) => { calls.push(only); return report; } });
    const selective = ctx(STOP_ALL_PATH, true, { only: ["Draft", "RUN-1"] });
    await route(selective.value as never);
    expect(selective.sent[0]![0]).toBe(200);
    expect(calls).toEqual([["Draft", "RUN-1"]]);
    for (const body of [null, [], "Draft", 1, true, { only: null }, { only: "Draft" }, { only: [] }, { only: [1] }, { only: [""] }, { only: ["   "] }, { only: ["Draft", null] }, { only: ["x".repeat(401)] }, { only: Array(101).fill("Draft") }, { everything: true }, { only: ["Draft"], extra: true }]) {
      const invalid = ctx(STOP_ALL_PATH, true, body);
      await route(invalid.value as never);
      expect(invalid.sent[0]![0], JSON.stringify(body)).toBe(400);
      expect(calls).toHaveLength(1);
    }
    const broken = ctx(STOP_ALL_PATH);
    broken.value.readBody = async () => { throw Object.assign(new Error("invalid JSON body"), { status: 400 }); };
    await expect(route(broken.value as never)).rejects.toThrow("invalid JSON body");
    expect(calls).toHaveLength(1);
    const expired = ctx(STOP_ALL_PATH);
    expired.value.readBody = async () => { expired.value.capability = false; return {}; };
    const expiring = createStopAllRoute({ active: () => expired.value.capability, stop: async () => { throw new Error("must not stop"); } });
    await expiring(expired.value as never);
    expect(expired.sent[0]![0]).toBe(401);
  });

});
