import { describe, expect, it } from "vitest";
import { createStopAllRoute, personLines, STOP_ALL_PATH, stopChildren, stopReportWords, type ChildStopHost, type ChildTask, type JobsStopped, type StopReport } from "./stop-children.ts";
import type { StoppedSwarm } from "./swarm.ts";

const swarm = (threads: string[], extra: Partial<StoppedSwarm> = {}): StoppedSwarm =>
  ({ id: "s1", goal: "check every page", total: 10, done: 3, stopped: threads.length, unstarted: 10 - 3 - threads.length, threads, ...extra });

function host(input: { swarms?: StoppedSwarm[]; tasks?: ChildTask[]; jobs?: Record<string, JobsStopped>; failTurn?: string[]; teammates?: { name: string; running: boolean }[] } = {}) {
  const stoppedTurns: string[] = [];
  const jobCalls: string[] = [];
  const notes: Array<[string, string]> = [];
  const changed: string[] = [];
  const teammateCalls: Array<[string, string]> = [];
  const value: ChildStopHost = {
    stopSwarms: () => input.swarms ?? [],
    childTasks: () => input.tasks ?? [],
    stopTurn: async (_bot, threadId) => {
      if (input.failTurn?.includes(threadId)) throw new Error("unreachable");
      stoppedTurns.push(threadId);
    },
    stopJobs: async (threadId) => { jobCalls.push(threadId); return input.jobs?.[threadId] ?? { stopped: [], partly: [], left: [] }; },
    stopTeammates: (threadId, byName) => { teammateCalls.push([threadId, byName]); return input.teammates ?? []; },
    changed: (threadId) => { changed.push(threadId); },
    note: (threadId, line) => { notes.push([threadId, line]); },
    log: () => undefined,
  };
  return { value, stoppedTurns, jobCalls, notes, changed, teammateCalls };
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

  it("writes plain lines for the person", () => {
    const report: StopReport = { swarms: [], tasks: ["A", "B"], kept: [], unreachable: [], jobs: { stopped: [], partly: [], left: [] }, teammates: [] };
    expect(personLines(report)).toEqual(["Stopped the tasks this chat started: “A”, “B”"]);
  });
});

describe("the stop_all route", () => {
  const ctx = (path: string, capability = true) => {
    const sent: Array<[number, unknown]> = [];
    return {
      sent,
      value: {
        req: {} as never, res: {} as never, url: new URL(`http://x${path}`), path, method: "POST",
        json: ((_res: unknown, status: number, body: unknown) => { sent.push([status, body]); }) as never,
        sender: { id: "dog", name: "Olive" } as never, threadId: "lead", capability, readBody: async () => ({}),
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
});
