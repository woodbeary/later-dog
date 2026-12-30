import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { RuntimeEvent } from "../contracts.ts";
import { ROUTINE_RESUME_MAX_AGE_MS, RoutineManager, type RoutineInput, type RoutineManagerOptions, type RoutineRun } from "../routines.ts";
import { CUT_ROUTINE_ENDINGS, askedByRoutine, cutRoutineLine } from "./cut-routine.ts";

const RESUMED = "later.dog restarted while this routine run was working";
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function home(extra: Partial<RoutineManagerOptions> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "laterdog-cut-routine-"));
  dirs.push(dir);
  let now = new Date(2026, 7, 17, 8, 0, 0).getTime();
  let dogBusy = false;
  const started: Array<{ threadId: string; prompt: string }> = [];
  const goals: Array<{ threadId: string; prompt: string }> = [];
  const failed: RoutineRun[] = [];
  const cut: RoutineRun[] = [];
  const options: RoutineManagerOptions = {
    file: join(dir, "routines.json"),
    now: () => now,
    botState: () => dogBusy ? "busy" : "ready",
    goalState: () => "ready",
    conversationFor: (run) => run.target === "room-goal" ? "channel-thread" : "dog-thread",
    startTurn: async (_botId, threadId, prompt) => { started.push({ threadId, prompt }); },
    startGoal: async (_groupId, threadId, prompt) => { goals.push({ threadId, prompt }); },
    onRunFailed: (run) => failed.push(run),
    onRunCut: (run) => cut.push(run),
    ...extra,
  };
  let manager = new RoutineManager(options);
  return {
    started, goals, failed, cut,
    get manager() { return manager; },
    now: () => now,
    later: (ms: number) => { now += ms; },
    busy: (value: boolean) => { dogBusy = value; },
    restart: () => { manager = new RoutineManager(options); return manager; },
    routine: (input: Partial<RoutineInput> = {}) => manager.create({
      name: "Digest", prompt: "Post the digest", botId: "dog-1", schedule: { type: "daily", time: "09:00", weekdays: [0, 1, 2, 3, 4, 5, 6] }, ...input,
    }),
    press: async (routineId: string) => {
      manager.runNow(routineId);
      await manager.tick();
    },
    run: () => manager.listRuns()[0]!,
  };
}

const event = (threadId: string, rest: Record<string, unknown>) =>
  ({ eventId: "event", provider: "fake", threadId, createdAt: new Date().toISOString(), ...rest }) as unknown as RuntimeEvent;
const done = (threadId: string, ok = true) => event(threadId, { type: "turn.completed", ok, ...(ok ? {} : { stopReason: "interrupted" }) });
const asked = (threadId: string) => event(threadId, { type: "request.opened", summary: "Send the digest?" });
const channel = { target: "room-goal" as const, groupId: "channel-1" };

describe("a routine cut by a restart", () => {
  it("runs a channel routine again once, told to check, and ends it after a second cut with a line for its channel", async () => {
    const h = home();
    await h.press(h.routine(channel).id);
    h.restart();
    expect(h.run()).toMatchObject({ status: "queued", threadId: "channel-thread" });
    await h.manager.tick();
    expect(h.goals).toHaveLength(2);
    expect(h.goals[1]!.threadId).toBe("channel-thread");
    expect(h.goals[1]!.prompt).toContain(RESUMED);
    expect(h.goals[1]!.prompt.endsWith(h.goals[0]!.prompt)).toBe(true);
    h.restart();
    await h.manager.tick();
    expect(h.goals).toHaveLength(2);
    expect(h.run()).toMatchObject({ status: "failed", goalStatus: "failed", error: CUT_ROUTINE_ENDINGS.twice });
    expect(h.cut.map((run) => [run.target, run.threadId, run.error])).toEqual([["room-goal", "channel-thread", CUT_ROUTINE_ENDINGS.twice]]);
    expect(h.failed).toHaveLength(1);
    expect(cutRoutineLine(h.run())).toBe(`Routine “Digest”: ${CUT_ROUTINE_ENDINGS.twice}`);
  });

  it("is not run again while it only waited for the person, and says so", async () => {
    const card = home();
    await card.press(card.routine().id);
    card.manager.handleRuntimeEvent(asked("dog-thread"));
    card.restart();
    await card.manager.tick();
    expect(card.run()).toMatchObject({ status: "failed", error: CUT_ROUTINE_ENDINGS.waiting });
    expect(card.started).toHaveLength(1);
    expect(card.cut).toHaveLength(1);

    const goal = home();
    await goal.press(goal.routine(channel).id);
    goal.manager.finishGoalRun(goal.run().id, "needs-input", "Which week?");
    goal.restart();
    await goal.manager.tick();
    expect(goal.run()).toMatchObject({ status: "failed", error: CUT_ROUTINE_ENDINGS.waiting });
    expect(goal.goals).toHaveLength(1);

    let teammateNeedsYou = false;
    const teammate = home({ hasPendingDelegations: () => true, heldForPerson: () => teammateNeedsYou });
    await teammate.press(teammate.routine().id);
    teammate.manager.handleRuntimeEvent(done("dog-thread"));
    teammateNeedsYou = true;
    teammate.restart();
    expect(teammate.run()).toMatchObject({ status: "failed", error: CUT_ROUTINE_ENDINGS.waiting });
    expect(teammate.manager.rerunsCutTurn("dog-thread")).toBe(false);
  });

  it("says why when it was started too long ago, at the restart or while it waited for a busy dog", async () => {
    const h = home();
    await h.press(h.routine({ timeoutMinutes: null }).id);
    h.later(ROUTINE_RESUME_MAX_AGE_MS + 1);
    h.restart();
    expect(h.run()).toMatchObject({ status: "failed", error: CUT_ROUTINE_ENDINGS.old });
    expect(h.cut.map((run) => run.error)).toEqual([CUT_ROUTINE_ENDINGS.old]);

    const waited = home();
    await waited.press(waited.routine().id);
    waited.busy(true);
    waited.restart();
    await waited.manager.tick();
    waited.later(ROUTINE_RESUME_MAX_AGE_MS + 1);
    waited.busy(false);
    await waited.manager.tick();
    expect(waited.started).toHaveLength(1);
    expect(waited.run()).toMatchObject({ status: "failed", error: CUT_ROUTINE_ENDINGS.old });
    expect(waited.cut.map((run) => run.error)).toEqual([CUT_ROUTINE_ENDINGS.old]);
  });

  it("is not run again when its routine was deleted or its schedule turned off", async () => {
    const gone = home();
    const deleted = gone.routine();
    await gone.press(deleted.id);
    gone.manager.remove(deleted.id);
    gone.restart();
    expect(gone.run()).toMatchObject({ status: "failed", error: CUT_ROUTINE_ENDINGS.deleted });

    const off = home();
    const scheduled = off.routine();
    off.later(scheduled.nextRunAt! - off.now());
    await off.manager.tick();
    off.manager.update(scheduled.id, { enabled: false });
    off.restart();
    await off.manager.tick();
    expect(off.run()).toMatchObject({ status: "failed", error: CUT_ROUTINE_ENDINGS.off });
    expect(off.started).toHaveLength(1);
  });

  it("still runs again what the person started on a routine that is off, and a one-off", async () => {
    const pressed = home();
    await pressed.press(pressed.routine({ enabled: false }).id);
    pressed.restart();
    expect(pressed.run()).toMatchObject({ status: "queued" });

    const once = home();
    const routine = once.routine({ schedule: { type: "once", at: new Date(2026, 7, 17, 8, 5).getTime() } });
    once.later(routine.nextRunAt! - once.now());
    await once.manager.tick();
    expect(once.manager.listRoutines()[0]!.enabled).toBe(false);
    once.restart();
    await once.manager.tick();
    expect(once.started).toHaveLength(2);
  });

  it("runs a cut webhook run again, unless its webhook has been paused since", async () => {
    let on = true;
    const h = home({ webhookOn: () => on });
    const delivery = { webhookId: "hook", webhookName: "Orders", prompt: "An order arrived", botId: "dog-1", runOn: "dog" as const, receivedAt: Date.now() };
    h.manager.enqueueWebhook({ ...delivery, deliveryId: "one" });
    await h.manager.tick();
    h.restart();
    await h.manager.tick();
    expect(h.started[1]!.prompt).toContain(RESUMED);
    h.manager.handleRuntimeEvent(done("dog-thread"));

    h.manager.enqueueWebhook({ ...delivery, deliveryId: "two" });
    await h.manager.tick();
    on = false;
    h.restart();
    await h.manager.tick();
    const second = h.manager.listRuns().find((run) => run.deliveryId === "two")!;
    expect(second).toMatchObject({ status: "failed", error: CUT_ROUTINE_ENDINGS.webhookOff });
    expect(h.cut.map((run) => run.id)).toEqual([second.id]);
    expect(h.started).toHaveLength(3);
  });

  it("keeps what an engine reports while later.dog stops from ending the run or its wait", async () => {
    const working = home();
    await working.press(working.routine().id);
    working.manager.cutForRestart();
    working.manager.handleRuntimeEvent(done("dog-thread", false));
    working.manager.failThread("dog-thread", "The engine stopped");
    expect(working.run().status).toBe("running");
    working.restart();
    expect(working.run()).toMatchObject({ status: "queued" });

    const waiting = home();
    await waiting.press(waiting.routine().id);
    waiting.manager.handleRuntimeEvent(asked("dog-thread"));
    waiting.manager.cutForRestart();
    waiting.manager.handleRuntimeEvent(event("dog-thread", { type: "request.resolved", behavior: "deny" }));
    waiting.restart();
    expect(waiting.run()).toMatchObject({ status: "failed", error: CUT_ROUTINE_ENDINGS.waiting });

    const goal = home();
    await goal.press(goal.routine(channel).id);
    goal.manager.cutForRestart();
    goal.manager.finishGoalRun(goal.run().id, "stopped", "Stopped");
    expect(goal.run().status).toBe("running");
  });

  it("still records a run that finishes while later.dog stops, so it is not done twice", async () => {
    const h = home();
    await h.press(h.routine().id);
    h.manager.cutForRestart();
    h.manager.handleRuntimeEvent(done("dog-thread"));
    h.restart();
    await h.manager.tick();
    expect(h.run().status).toBe("completed");
    expect(h.started).toHaveLength(1);
  });

  it("claims the chat's cut turn only when the routine's own turn was the one running", async () => {
    const working = home();
    await working.press(working.routine().id);
    working.restart();
    expect(working.manager.rerunsCutTurn("dog-thread")).toBe(true);

    const waiting = home({ hasPendingDelegations: () => true });
    await waiting.press(waiting.routine().id);
    waiting.manager.handleRuntimeEvent(done("dog-thread"));
    expect(waiting.run()).toMatchObject({ status: "waiting", attention: "Waiting on another dog" });
    waiting.restart();
    expect(waiting.run()).toMatchObject({ status: "queued" });
    expect(waiting.manager.rerunsCutTurn("dog-thread")).toBe(false);
  });

  it("counts only the cut stretch as the routine's while it waits to run again", async () => {
    const h = home();
    await h.press(h.routine().id);
    const startedAt = h.run().startedAt!;
    h.later(60_000);
    h.restart();
    expect(h.manager.runDuring("dog-thread", startedAt)).toBeTruthy();
    expect(h.manager.runDuring("dog-thread", startedAt + 120_000)).toBeNull();
    await h.manager.tick();
    expect(h.manager.runDuring("dog-thread", startedAt + 120_000)).toBeTruthy();
  });

  it("takes a routine's own instructions, and every line of a webhook run, for the routine's", () => {
    const path = [{ at: 1, fromRoutine: true }, { at: 2 }];
    expect(askedByRoutine({}, path, 1)).toBe(true);
    expect(askedByRoutine({}, path, 2)).toBe(false);
    expect(askedByRoutine({ webhookId: "hook" }, path, 2)).toBe(true);
    expect(askedByRoutine(null, path, 1)).toBe(false);
  });
});
