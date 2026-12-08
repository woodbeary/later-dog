import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { NativeActor, NativeObservation } from "../../shared/native-runs.ts";
import { helperNoteAge, helperNoteLine } from "../../shared/native-run-selectors.ts";
import type { RuntimeEvent } from "../../shared/runtime-events.ts";
import { HELPER_NOTE_LIMIT, helperNoteOf, helperNoteText } from "./helper-progress-note.ts";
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
  const observe = (observation: NativeObservation, at: number) => projector.observe({ eventId: `e-${++sequence}`, threadId: "chat", provider: "claude", providerInstanceId: "account-a", turnId: "turn-1", createdAt: new Date(at).toISOString(), type: "native.observed", observation } as RuntimeEvent)!;
  return { observe, store };
}

const helper: NativeActor = { id: "helper", parentId: "parent", kind: "subagent", label: "Look up rates", state: "running", startedAt: 1_000, background: true };
const message = (id: string, text: string, actorId = "helper", label = "Message") => ({ kind: "activity" as const, activity: { id, actorId, kind: "message" as const, label, state: "done" as const, startedAt: 0, endedAt: 0, text } });

describe("a helper's progress note", () => {
  it("is the first plain line of what the helper last said, kept short", () => {
    expect(helperNoteText("**Progress:** 146 done (61 searches this session)\n\nMore detail")).toBe("Progress: 146 done (61 searches this session)");
    expect(helperNoteText("\n---\n- 40 searches in 52 s")).toBe("40 searches in 52 s");
    expect(helperNoteText("   ")).toBeUndefined();
    const long = helperNoteText(`Sustained operation confirmed: ${"now at 146 done across three relaunch cycles, ".repeat(6)}`)!;
    expect(long.length).toBeLessThanOrEqual(HELPER_NOTE_LIMIT);
    expect(long.endsWith("…")).toBe(true);
  });

  it("comes only from a helper's finished messages, never its instructions or the dog's own words", () => {
    expect(helperNoteOf(message("a", "146 done").activity, 5)).toEqual({ text: "146 done", at: 5 });
    expect(helperNoteOf(message("b", "Do the work", "helper", "Subagent instructions").activity, 5)).toBeUndefined();
    expect(helperNoteOf(message("c", "I'm on it", "parent").activity, 5)).toBeUndefined();
    expect(helperNoteOf({ ...message("d", "half a sen").activity, state: "running" }, 5)).toBeUndefined();
    expect(helperNoteOf({ ...message("e", "ran ls").activity, kind: "tool" }, 5)).toBeUndefined();
  });

  it("rides on the helper in the run with the time it was written, and the latest one wins", () => {
    const { observe, store } = fixture();
    observe({ kind: "actor", actor: helper }, 1_000);
    observe(message("instructions", "Look up the rates for every client", "helper", "Subagent instructions"), 1_100);
    expect(store.list("chat").runs[0]!.actors.find(actor => actor.id === "helper")!.note).toBeUndefined();
    observe(message("m1", "40 searches in 52 s"), 2_000);
    observe(message("m2", "146 done (61 searches this session)"), 3_000);
    observe(message("parent-line", "Still waiting on the helper", "parent"), 3_500);
    const run = observe({ kind: "actor", actor: { ...helper, activity: "Reading results" } }, 4_000);
    expect(run.actors.find(actor => actor.id === "helper")!.note).toEqual({ text: "146 done (61 searches this session)", at: 3_000 });
    expect(run.actors.find(actor => actor.id === "parent")!.note).toBeUndefined();
  });

  it("reads as one quiet line with how long ago it came", () => {
    expect(helperNoteLine({ text: "146 of 300 checked", at: 0 }, 2 * 60_000 + 5_000)).toBe("146 of 300 checked · 2 min ago");
    expect(helperNoteLine({ text: "146 of 300 checked", at: 0 }, 10_000)).toBe("146 of 300 checked · just now");
    expect(helperNoteLine(undefined, 0)).toBeNull();
    expect(helperNoteAge(3 * 60 * 60_000)).toBe("3 hr ago");
    expect(helperNoteAge(3 * 24 * 60 * 60_000)).toBe("3 days ago");
  });
});
