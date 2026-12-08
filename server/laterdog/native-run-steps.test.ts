import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { NativeActivity } from "../../shared/native-runs.ts";
import type { RuntimeEvent } from "../../shared/runtime-events.ts";
import { NativeRunProjector } from "./native-run-projector.ts";
import { ensureNativeRuns, nativeRunLimits, NativeRunStore } from "./native-run-store.ts";
import { keepSteps, STEPS_GAP_ID } from "./native-run-steps.ts";

const databases: DatabaseSync[] = [];
afterEach(() => { for (const database of databases.splice(0)) database.close(); });

function fixture() {
  const database = new DatabaseSync(":memory:");
  databases.push(database);
  ensureNativeRuns(database);
  const store = new NativeRunStore({ read: <T>(fn: (database: DatabaseSync) => T): T => fn(database), write: <T>(fn: (database: DatabaseSync) => T): T => fn(database) });
  const projector = new NativeRunProjector(store, () => undefined, () => ({ botId: "dog", label: "Scout" }));
  let sequence = 0;
  const event = (data: Record<string, unknown>) => projector.observe({ eventId: `e-${++sequence}`, threadId: "chat", provider: "claude", providerInstanceId: "account-a", turnId: "turn-1", createdAt: new Date(1_000 + sequence).toISOString(), nativeSequence: sequence, ...data } as RuntimeEvent);
  const step = (activity: Partial<NativeActivity> & { id: string }) => event({ type: "native.observed", observation: { kind: "activity", activity: { actorId: "parent", kind: "tool", label: "Read", state: "done", startedAt: 1_000, ...activity } } });
  const all = (runId: string) => {
    const rows: NativeActivity[] = [];
    let cursor: string | undefined;
    do {
      const page = store.detail("chat", runId, cursor, 200)!;
      rows.push(...page.activities);
      cursor = page.nextCursor;
    } while (cursor);
    return rows;
  };
  return { database, store, event, step, all };
}

describe("how long a run's steps are kept", () => {
  it("keeps the first hundred and the last nine hundred settled steps, and every open one", () => {
    const steps = Array.from({ length: 1_500 }, (_, index) => ({ id: `s-${index}`, sequence: index + 1, open: index === 700 ? 1 : 0, startedAt: index, bytes: 10 }));
    const { kept, dropped } = keepSteps(steps, nativeRunLimits);
    expect(kept).toHaveLength(nativeRunLimits.activities);
    expect(kept.slice(0, 100).map(step => step.id)).toEqual(steps.slice(0, 100).map(step => step.id));
    expect(kept.some(step => step.id === "s-700")).toBe(true);
    expect(kept.at(-1)!.id).toBe("s-1499");
    expect(dropped.every(step => step.sequence > 100 && step.sequence < 1_500 - 899 + 1)).toBe(true);
  });

  it("shows where the middle was left out, so diagnostics still see how a long run began", () => {
    const { step, store, all, event } = fixture();
    let run;
    for (let index = 0; index < 1_200; index += 1) run = step({ id: `step-${index}`, label: index === 0 ? "First look" : "Read", startedAt: 1_000 + index });
    const rows = all(run!.id);
    expect(rows[0]!.label).toBe("First look");
    expect(rows.slice(0, 100).map(row => row.id)).toEqual(Array.from({ length: 100 }, (_, index) => `step-${index}`));
    expect(rows[100]).toMatchObject({ id: STEPS_GAP_ID, kind: "notice", text: "200 steps in between were not kept" });
    expect(rows.at(-1)!.id).toBe("step-1199");
    expect(rows.filter(row => row.id !== STEPS_GAP_ID)).toHaveLength(nativeRunLimits.activities);
    expect(store.get(run!.id)).toMatchObject({ truncated: true, activityCount: 1_200 });
    event({ type: "turn.completed", ok: true });
    expect(all(run!.id)[100]!.id).toBe(STEPS_GAP_ID);
  });

  it("closes steps left open once their run has ended", () => {
    const { step, event, all } = fixture();
    const run = step({ id: "thinking", kind: "reasoning", label: "Thinking", state: "running" })!;
    event({ type: "turn.completed", ok: true });
    expect(all(run.id).find(row => row.id === "thinking")).toMatchObject({ state: "stopped", endedAt: expect.any(Number) });
  });

  it("closes steps left open when the server comes back after stopping mid-run", () => {
    const { step, store, all } = fixture();
    const run = step({ id: "search", kind: "search", label: "Search", state: "running" })!;
    store.recoverInterrupted(9_000);
    expect(all(run.id)[0]).toMatchObject({ state: "stopped", endedAt: 9_000 });
  });
});
