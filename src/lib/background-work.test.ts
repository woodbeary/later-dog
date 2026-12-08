import { describe, expect, it, vi } from "vitest";
import type { CloudTaskSummary } from "../../shared/cloud-task";
import type { NativeActor, NativeRun } from "../../shared/native-runs";

vi.mock("@/state/store", () => ({ api: vi.fn() }));

const { BACKGROUND_FINISHED_MS, backgroundWorkGoing, backgroundWorkRows } = await import("./background-work");
const { chatUsageRingShown } = await import("@/components/ChatUsageButton");

const NOW = 1_800_000_000_000;

const actor = (id: string, over: Partial<NativeActor> = {}): NativeActor => ({ id, kind: "subagent", label: `helper ${id}`, state: "running", startedAt: NOW - 60_000, parentId: "parent", ...over });
const run = (actors: NativeActor[], over: Partial<NativeRun> = {}): NativeRun => ({
  id: "run-1", threadId: "chat", turnId: "turn", provider: "codex", revision: 1, startedAt: NOW - 120_000, state: "running", observation: "live",
  actors: [{ id: "parent", kind: "parent", label: "Rex", state: "running", startedAt: NOW - 120_000 }, ...actors], activityCount: 0, failureCount: 0, limitations: [], ...over,
});
const job = (id: string, over: Partial<CloudTaskSummary> = {}): CloudTaskSummary => ({
  id, title: `job ${id}`, state: "running", backend: "local", repository: "acme/app", kind: "code", createdAt: new Date(NOW - 300_000).toISOString(),
  updatedAt: new Date(NOW - 10_000).toISOString(), outputBranch: "b", conversationId: "chat", screen: false, stoppable: true, publishable: false, ...over,
} as CloudTaskSummary);
const source = (over: Partial<Parameters<typeof backgroundWorkRows>[0]> = {}) => ({ botId: "rex", threadId: "chat", botThreadId: "chat", runs: [], jobs: [], now: NOW, ...over });

describe("background work rows for a chat", () => {
  it("is empty when nothing runs", () => {
    expect(backgroundWorkRows(source())).toEqual([]);
    expect(backgroundWorkGoing([])).toBe(0);
  });

  it("lists running helpers with a stop only when the engine allows one", () => {
    const rows = backgroundWorkRows(source({ runs: [run([actor("a", { canStop: true }), actor("b")])] }));
    expect(rows.map((row) => [row.title, row.status, row.stop?.kind ?? null])).toEqual([["helper a", "running", "actor"], ["helper b", "running", null]]);
    expect(rows[0]!.open).toEqual({ to: "work", threadId: "chat", runId: "run-1" });
    expect(rows[0]!.stop).toEqual({ kind: "actor", threadId: "chat", runId: "run-1", actorId: "a" });
  });

  it("carries a running helper's latest progress note, and leaves it off once the helper is done", () => {
    const note = { text: "146 of 300 checked", at: NOW - 120_000 };
    const rows = backgroundWorkRows(source({ runs: [run([actor("a", { note }), actor("b", { note, state: "done", endedAt: NOW - 1_000 })])] }));
    expect(rows.map((row) => [row.title, row.note])).toEqual([["helper a", note], ["helper b", undefined]]);
  });

  it("keeps finished helpers only for a while and never offers to stop them", () => {
    const rows = backgroundWorkRows(source({ runs: [run([actor("new", { state: "done", endedAt: NOW - 60_000, canStop: true }), actor("old", { state: "done", endedAt: NOW - BACKGROUND_FINISHED_MS - 1 })], { observation: "complete" })] }));
    expect(rows.map((row) => [row.title, row.status, row.stop])).toEqual([["helper new", "finished", undefined]]);
    expect(backgroundWorkGoing(rows)).toBe(0);
  });

  it("treats helpers of a run no longer watched as finished", () => {
    const rows = backgroundWorkRows(source({ runs: [run([actor("a", { lastActivityAt: NOW - 1_000, canStop: true })], { observation: "interrupted" })] }));
    expect(rows.map((row) => [row.status, row.stop])).toEqual([["finished", undefined]]);
  });

  it("counts helpers the dog reports beyond the ones it can see", () => {
    const rows = backgroundWorkRows(source({ runs: [run([actor("a")])], work: { kind: "running", helpers: 3 } }));
    expect(rows.find((row) => row.id === "helpers")).toMatchObject({ kind: "helper", status: "running", count: 2 });
    expect(backgroundWorkGoing(rows)).toBe(3);
  });

  it("lists computer jobs the chat has running", () => {
    const rows = backgroundWorkRows(source({ work: { kind: "running", computerJobs: 2, computerSince: NOW - 5_000 } }));
    expect(rows).toEqual([{ id: "computer", kind: "computer", title: "", status: "running", at: NOW - 5_000, count: 2 }]);
  });

  it("lists the chat's coding jobs, stoppable while active, and recent finished ones", () => {
    const rows = backgroundWorkRows(source({ jobs: [
      job("live"),
      job("queued", { state: "queued", stoppable: false }),
      job("done", { state: "ready", finishedAt: new Date(NOW - 60_000).toISOString() }),
      job("stale", { state: "ready", finishedAt: new Date(NOW - BACKGROUND_FINISHED_MS - 60_000).toISOString() }),
      job("elsewhere", { conversationId: "other" }),
    ] }));
    expect(rows.map((row) => [row.id, row.status, row.stop?.kind ?? null])).toEqual([["job:live", "running", "job"], ["job:queued", "waiting", null], ["job:done", "finished", null]]);
    expect(rows[0]!.open).toEqual({ to: "job", jobId: "live" });
  });

  it("lists task chats this chat started, not the ones started elsewhere", () => {
    const tasks = [
      { threadId: "chat", title: "This chat", createdAt: NOW - 1 },
      { threadId: "t1", title: "Fix login", createdAt: NOW - 50_000, busy: true, openedBy: { botId: "rex", name: "Rex", threadId: "chat", at: NOW - 50_000 } },
      { threadId: "t2", title: "Ask", createdAt: NOW - 40_000, activity: "waiting-on-you" as const, openedBy: { botId: "rex", name: "Rex", at: NOW - 40_000 } },
      { threadId: "t3", title: "Elsewhere", createdAt: NOW - 30_000, busy: true, openedBy: { botId: "rex", name: "Rex", threadId: "other", at: NOW } },
      { threadId: "t4", title: "From a teammate", createdAt: NOW - 30_000, busy: true, openedBy: { botId: "fido", name: "Fido", at: NOW } },
      { threadId: "t5", title: "Idle", createdAt: NOW - 30_000, openedBy: { botId: "rex", name: "Rex", at: NOW } },
      { threadId: "t6", title: "Closed", createdAt: NOW - 30_000, archivedAt: NOW - 1_000, openedBy: { botId: "rex", name: "Rex", at: NOW } },
    ];
    const rows = backgroundWorkRows(source({ tasks }));
    expect(rows.map((row) => [row.title, row.status])).toEqual([["Ask", "needsYou"], ["Fix login", "running"], ["Closed", "finished"]]);
    expect(rows[1]!.open).toEqual({ to: "task", botId: "rex", threadId: "t1" });
  });

  it("lists the teammates the chat waits on, by the task chat's own wait when it is a task", () => {
    const waitingOn = [{ botId: "fido", name: "Fido", threadId: "f1", state: "running" as const }, { botId: "max", name: "Max", state: "needsYou" as const }, { botId: "bo", name: "Bo", state: "queued" as const }];
    const main = backgroundWorkRows(source({ waitingOn }));
    expect(main.map((row) => [row.title, row.status, row.open])).toEqual([
      ["Max", "needsYou", { to: "dog", botId: "max" }],
      ["Fido", "running", { to: "task", botId: "fido", threadId: "f1" }],
      ["Bo", "waiting", { to: "dog", botId: "bo" }],
    ]);
    const inTask = backgroundWorkRows(source({ threadId: "t1", waitingOn, tasks: [{ threadId: "t1", title: "Task", createdAt: NOW, waitingOn: [waitingOn[0]!] }] }));
    expect(inTask.map((row) => row.title)).toEqual(["Fido"]);
    expect(backgroundWorkRows(source({ threadId: "t9", waitingOn }))).toEqual([]);
  });
});

describe("the usage ring's background rule", () => {
  const quiet = { id: "claude", name: "Claude", driver: "claudeAgent", plan: "max", ok: true, error: null, extra: [],
    weekly: { available: true, usedPercent: 10, remainingPercent: 90, resetsAt: null },
    fiveHour: { available: true, usedPercent: 10, remainingPercent: 90, resetsAt: null } } as Parameters<typeof chatUsageRingShown>[0];

  it("shows while background work goes on, even when usage is low", () => {
    expect(chatUsageRingShown(quiet, undefined, null)).toBe(false);
    expect(chatUsageRingShown(quiet, undefined, null, 0)).toBe(false);
    expect(chatUsageRingShown(quiet, undefined, null, 1)).toBe(true);
  });
});
