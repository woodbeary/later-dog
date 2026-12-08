import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { NativeActor } from "../../shared/native-runs.ts";
import type { RuntimeEvent } from "../../shared/runtime-events.ts";
import { ClaudeNativeActivity } from "./claude-native-activity.ts";
import { ENGINE_GONE_ACTIVITY, SUPERSEDE_QUIET_MS } from "./native-run-closing.ts";
import { NativeRunProjector } from "./native-run-projector.ts";
import { ensureNativeRuns, NativeRunStore } from "./native-run-store.ts";

const databases: DatabaseSync[] = [];
afterEach(() => { for (const database of databases.splice(0)) database.close(); });

function fixture() {
  const database = new DatabaseSync(":memory:");
  databases.push(database);
  ensureNativeRuns(database);
  const store = new NativeRunStore({ read: <T>(fn: (database: DatabaseSync) => T): T => fn(database), write: <T>(fn: (database: DatabaseSync) => T): T => fn(database) });
  const projector = new NativeRunProjector(store, () => undefined, () => ({ botId: "dog", label: "Scout" }));
  let sequence = 0;
  const event = (data: Record<string, unknown>, at = 1_000) => projector.observe({ eventId: `e-${++sequence}`, threadId: "chat", provider: "claude", providerInstanceId: "account-a", turnId: "turn-1", createdAt: new Date(at).toISOString(), ...data } as RuntimeEvent);
  return { store, projector, event };
}

const helper: NativeActor = { id: "helper", parentId: "parent", kind: "subagent", label: "Build the campaign", state: "running", startedAt: 1_000, background: true };

describe("a helper that stopped stops showing as running", () => {
  it("when a resumed helper's unattributed messages end with its task", () => {
    let clock = 1_000;
    const { event, store } = fixture();
    const native = new ClaudeNativeActivity(observation => event({ type: "native.observed", observation }, clock), { version: "2.1.316", sessionId: "session", now: () => clock });
    native.receive({ type: "system", subtype: "task_started", task_id: "agent-a", run_id: "run-02", task_type: "local_agent", tool_use_id: "spawn-now", description: "Build single main campaign", spawn_depth: 1, is_backgrounded: true });
    native.receive({ type: "assistant", uuid: "resumed", agent_id: "agent-a", parent_tool_use_id: "spawn-from-the-last-session", message: { id: "m", content: [{ type: "text", text: "Picking up where I stopped" }] } });
    const before = store.list("chat").runs[0]!;
    const uncertain = before.actors.find(actor => actor.id.startsWith("claude-unattributed-"))!;
    expect(uncertain.state).toBe("running");
    clock = 5_000;
    native.receive({ type: "system", subtype: "task_notification", task_id: "agent-a", run_id: "run-02", tool_use_id: "spawn-now", status: "completed", summary: "Done" });
    event({ type: "turn.completed", ok: true }, 6_000);
    const after = store.list("chat").runs[0]!;
    expect(after.actors.find(actor => actor.id === uncertain.id)).toMatchObject({ state: "done", endedAt: 5_000 });
    expect(after.observation).toBe("complete");
    expect(store.live("chat")).toEqual([]);
  });

  it("when the engine's session ends before the turn does", () => {
    const { event } = fixture();
    event({ type: "turn.started" });
    event({ type: "native.observed", observation: { kind: "actor", actor: helper } });
    const run = event({ type: "session.exited" }, 4_000)!;
    expect(run.observation).toBe("interrupted");
    expect(run.actors.find(actor => actor.id === "helper")).toMatchObject({ state: "stopped", endedAt: 4_000, activity: ENGINE_GONE_ACTIVITY });
    expect(run.actors.find(actor => actor.id === "parent")).toMatchObject({ state: "stopped", endedAt: 4_000 });
  });

  it("when a turn never reported its end and a newer one starts for the same dog", () => {
    const { event, store } = fixture();
    const orphan = event({ type: "turn.started", providerInstanceId: "warm-account", turnId: "warm-up" }, 1_000)!;
    const newer = event({ type: "turn.started", providerInstanceId: "account-b", turnId: "real" }, 1_000 + SUPERSEDE_QUIET_MS + 1)!;
    expect(store.get(orphan.id)).toMatchObject({ observation: "interrupted", state: "stopped" });
    expect(store.live("chat").map(run => run.id)).toEqual([newer.id]);
  });

  it("but not a quiet run that still has a helper going, or one that only just started", () => {
    const { event, store } = fixture();
    const busy = event({ type: "turn.started", turnId: "with-helper" }, 1_000)!;
    event({ type: "native.observed", turnId: "with-helper", observation: { kind: "actor", actor: helper } }, 1_000);
    const fresh = event({ type: "turn.started", providerInstanceId: "account-c", turnId: "fresh" }, 1_000 + SUPERSEDE_QUIET_MS + 1)!;
    event({ type: "turn.started", providerInstanceId: "account-d", turnId: "newest" }, 1_000 + SUPERSEDE_QUIET_MS + 2);
    expect(store.live("chat").map(run => run.id)).toEqual(expect.arrayContaining([busy.id, fresh.id]));
  });
});
