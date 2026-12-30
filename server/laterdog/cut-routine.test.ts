import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { RuntimeEvent } from "../contracts.ts";
import { RoutineManager, type RoutineInput, type RoutineManagerOptions, type RoutineRun } from "../routines.ts";
import { CUT_ROUTINE_ENDINGS, CUT_ROUTINE_NOTE, cutRoutineLine } from "./cut-routine.ts";
import { PICKUP_MAX_AGE_MS } from "./restart-pickup.ts";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function home(extra: Partial<RoutineManagerOptions> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "laterdog-cut-routine-"));
  dirs.push(dir);
  let now = new Date(2026, 7, 17, 8, 0, 0).getTime();
  const started: Array<{ threadId: string; prompt: string }> = [];
  const goals: Array<{ threadId: string; prompt: string }> = [];
  const failed: RoutineRun[] = [];
  const cut: RoutineRun[] = [];
  const options: RoutineManagerOptions = {
    file: join(dir, "routines.json"),
    now: () => now,
    botState: () => "ready",
    goalState: () => "ready",
    conversationFor: (run) => run.threadId ?? (run.target === "room-goal" ? "channel-thread" : "dog-thread"),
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
    later: (ms: number) => { now += ms; },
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
  it("runs again by itself once, told to check what it already did", async () => {
    const h = home();
    await h.press(h.routine().id);
    const first = h.run();
    h.restart();
    expect(h.run()).toMatchObject({ id: first.id, status: "queued", rerunAfterCut: true });
    expect(h.manager.rerunsThread("dog-thread")).toBe(true);
    await h.manager.tick();
    expect(h.started.map((turn) => turn.threadId)).toEqual(["dog-thread", "dog-thread"]);
    expect(h.started[1]!.prompt).toBe(`${CUT_ROUTINE_NOTE}\n\n${h.started[0]!.prompt}`);
    h.manager.handleRuntimeEvent(done("dog-thread"));
    expect(h.run()).toMatchObject({ id: first.id, status: "completed" });
    expect(h.failed).toEqual([]);
    expect(h.cut).toEqual([]);
  });

  it("ends after a second cut with a plain line, and is not run a third time", async () => {
    const h = home();
    await h.press(h.routine().id);
    h.restart();
    await h.manager.tick();
    h.restart();
    await h.manager.tick();
    expect(h.started).toHaveLength(2);
    expect(h.run()).toMatchObject({ status: "failed", error: CUT_ROUTINE_ENDINGS.twice });
    expect(h.cut.map((run) => [run.threadId, run.error])).toEqual([["dog-thread", CUT_ROUTINE_ENDINGS.twice]]);
    expect(h.failed).toHaveLength(1);
    expect(cutRoutineLine(h.run())).toBe(`Routine “Digest”: ${CUT_ROUTINE_ENDINGS.twice}`);
    expect(h.manager.rerunsThread("dog-thread")).toBe(false);
  });

  it("does the same for a channel routine, with the line for its channel", async () => {
    const h = home();
    await h.press(h.routine(channel).id);
    h.restart();
    await h.manager.tick();
    expect(h.goals.map((turn) => turn.prompt)).toEqual(["Post the digest", `${CUT_ROUTINE_NOTE}\n\nPost the digest`]);
    expect(h.run()).toMatchObject({ status: "running", threadId: "channel-thread" });
    expect(h.run().goalStatus).toBeUndefined();
    h.restart();
    expect(h.cut.map((run) => [run.target, run.threadId, run.error])).toEqual([["room-goal", "channel-thread", CUT_ROUTINE_ENDINGS.twice]]);
    expect(h.run()).toMatchObject({ status: "failed", goalStatus: "failed" });
  });

  it("is not run again while it only waited for the person", async () => {
    const card = home();
    await card.press(card.routine().id);
    card.manager.handleRuntimeEvent(asked("dog-thread"));
    card.restart();
    await card.manager.tick();
    expect(card.run()).toMatchObject({ status: "failed", error: CUT_ROUTINE_ENDINGS.waiting });
    expect(card.started).toHaveLength(1);

    const goal = home();
    await goal.press(goal.routine(channel).id);
    goal.manager.finishGoalRun(goal.run().id, "needs-input", "Which week?");
    goal.restart();
    await goal.manager.tick();
    expect(goal.run()).toMatchObject({ status: "failed", error: CUT_ROUTINE_ENDINGS.waiting });
    expect(goal.goals).toHaveLength(1);

    const teammate = home({ heldForPerson: () => true });
    await teammate.press(teammate.routine().id);
    teammate.restart();
    expect(teammate.run()).toMatchObject({ status: "failed", error: CUT_ROUTINE_ENDINGS.waiting });
  });

  it("runs again when it waited on another dog, whose request the restart ended", async () => {
    let pending = true;
    const h = home({ hasPendingDelegations: () => pending });
    await h.press(h.routine().id);
    h.manager.handleRuntimeEvent(done("dog-thread"));
    expect(h.run()).toMatchObject({ status: "waiting", attention: "Waiting on another dog" });
    pending = false;
    h.restart();
    await h.manager.tick();
    expect(h.started[1]!.prompt).toContain(CUT_ROUTINE_NOTE);
  });

  it("is not run again when it was cut too long ago", async () => {
    const h = home();
    await h.press(h.routine({ enabled: false }).id);
    h.later(PICKUP_MAX_AGE_MS + 1);
    h.restart();
    await h.manager.tick();
    expect(h.run()).toMatchObject({ status: "failed", error: CUT_ROUTINE_ENDINGS.old });
    expect(h.started).toHaveLength(1);
  });

  it("counts the age from the release that cut it, not from when a long run started", async () => {
    const h = home();
    await h.press(h.routine({ timeoutMinutes: null }).id);
    h.later(PICKUP_MAX_AGE_MS + 1);
    h.manager.cutForRestart();
    h.later(60_000);
    h.restart();
    expect(h.run()).toMatchObject({ status: "queued", rerunAfterCut: true });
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
    off.later(scheduled.nextRunAt! - new Date(2026, 7, 17, 8, 0, 0).getTime());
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
    expect(pressed.run()).toMatchObject({ status: "queued", rerunAfterCut: true });

    const once = home();
    const routine = once.routine({ schedule: { type: "once", at: new Date(2026, 7, 17, 8, 5).getTime() } });
    once.later(routine.nextRunAt! - new Date(2026, 7, 17, 8, 0, 0).getTime());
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
    expect(h.started[1]!.prompt).toBe(`${CUT_ROUTINE_NOTE}\n\n${h.started[0]!.prompt}`);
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
    working.restart();
    expect(working.run()).toMatchObject({ status: "queued", rerunAfterCut: true });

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

  it("treats only the cut stretch as the routine's while it waits to run again", async () => {
    const h = home();
    await h.press(h.routine().id);
    const startedAt = h.run().startedAt!;
    h.later(60_000);
    h.restart();
    expect(h.manager.runDuring("dog-thread", startedAt)).toBeTruthy();
    h.later(60_000);
    expect(h.manager.runDuring("dog-thread", startedAt + 120_000)).toBeNull();
  });

  it("does not ask a check again before running a cut run", async () => {
    let checks = 0;
    const h = home({ runCheck: async () => { checks += 1; return { kind: "news", output: "Two new orders" }; } });
    await h.press(h.routine({ check: { command: "./orders.sh" } }).id);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await h.manager.tick();
    h.manager.cutForRestart();
    h.restart();
    await h.manager.tick();
    expect(h.started).toHaveLength(2);
    expect(h.started[1]!.prompt).toContain("Two new orders");
    h.manager.handleRuntimeEvent(done("dog-thread"));
    expect(h.run().news).toBeUndefined();
    expect(checks).toBeLessThanOrEqual(1);
  });
});
