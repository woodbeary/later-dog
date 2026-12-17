import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { NativeActivity } from "../../shared/native-runs.ts";
import type { RuntimeEvent } from "../../shared/runtime-events.ts";
import { liveStep } from "../../shared/step-words.ts";
import { LIVE_STEP_THROTTLE_MS, liveStepsFrom } from "./live-step.ts";
import { NativeRunProjector } from "./native-run-projector.ts";
import { ensureNativeRuns, NativeRunStore } from "./native-run-store.ts";
import { ReplyTyping } from "./reply-typing.ts";

const databases: DatabaseSync[] = [];
afterEach(() => { for (const database of databases.splice(0)) database.close(); });

function fixture() {
  const database = new DatabaseSync(":memory:");
  databases.push(database);
  ensureNativeRuns(database);
  const access = { read: <T>(fn: (database: DatabaseSync) => T): T => fn(database), write: <T>(fn: (database: DatabaseSync) => T): T => fn(database) };
  const store = new NativeRunStore(access);
  const projector = new NativeRunProjector(store, () => undefined);
  let clock = 0;
  let sequence = 0;
  const typing = new ReplyTyping(() => clock);
  const steps = liveStepsFrom(access, () => clock, (threadId) => typing.since(threadId));
  const send = (at: number, data: Record<string, unknown>, threadId = "chat") => {
    clock = at;
    const event = { eventId: `e-${++sequence}`, threadId, provider: "claude", providerInstanceId: "account-a", turnId: `${threadId}-turn`, createdAt: new Date(at).toISOString(), ...data } as RuntimeEvent;
    projector.observe(event);
    typing.observe(event);
  };
  const words = (at: number, delta: string, threadId = "chat") => send(at, { type: "content.delta", streamKind: "assistant_text", delta }, threadId);
  const step = (at: number, id: string, extra: Partial<NativeActivity> = {}, threadId = "chat") =>
    send(at, { type: "native.observed", observation: { kind: "activity", activity: { id, actorId: "parent", kind: "tool", label: "Bash", state: "running", startedAt: at, ...extra } } }, threadId);
  const append = (at: number, id: string, output: string) =>
    send(at, { type: "native.observed", observation: { kind: "activity", append: "output", activity: { id, actorId: "parent", kind: "tool", label: "Bash", state: "running", startedAt: at, output } } });
  const run = (threadId = "chat") => store.live(threadId)[0];
  return { steps, send, step, append, words, run, at: (ms: number) => { clock = ms; } };
}

describe("the live step sent with a dog and a task", () => {
  it("is exactly liveStep of the chat's live run, and nothing when no run is live", () => {
    const f = fixture();
    expect(f.steps.step("chat")).toBeNull();
    f.send(1_000, { type: "turn.started" });
    const started = f.run()!;
    expect(f.steps.step("chat")).toEqual(liveStep(started));
    expect(f.steps.step("chat")).toEqual({ id: `${started.id}:thinking:0`, kind: "thinking", startedAt: 1_000, lastActivityAt: 1_000 });
    f.step(2_000, "bash");
    expect(f.steps.step("chat")).toEqual(liveStep(f.run()));
    expect(f.steps.step("chat")).toEqual({ id: "bash", kind: "running", startedAt: 2_000, lastActivityAt: 2_000 });
    expect(f.steps.step("elsewhere")).toBeNull();
    f.send(3_000, { type: "turn.completed", ok: true });
    expect(f.run()).toBeUndefined();
    expect(f.steps.step("chat")).toBeNull();
  });

  it.each([
    ["reasoning", "Thinking", "thinking"],
    ["tool", "Read", "reading"],
    ["tool", "Edit", "editing"],
    ["tool", "mcp__computer__screenshot", "screen"],
    ["search", "WebSearch: pickup times", "web"],
    ["message", "Message", "working"],
  ] as Array<[NativeActivity["kind"], string, string]>)("reads a %s step labelled %s as %s", (kind, label, expected) => {
    const f = fixture();
    f.step(1_000, "current", { kind, label });
    expect(f.steps.step("chat")).toMatchObject({ id: "current", kind: expected, startedAt: 1_000 });
  });

  it("keeps one id while the dog thinks between steps, until a new step arrives", () => {
    const f = fixture();
    f.step(1_000, "bash");
    f.step(2_000, "bash", { state: "done", endedAt: 2_000 });
    const runId = f.run()!.id;
    expect(f.steps.step("chat")).toEqual({ id: `${runId}:thinking:1`, kind: "thinking", startedAt: 2_000, lastActivityAt: 2_000 });
    f.at(9_000);
    expect(f.steps.step("chat")?.id).toBe(`${runId}:thinking:1`);
    f.at(30_000);
    expect(f.steps.step("chat")?.id).toBe(`${runId}:thinking:1`);
    f.step(31_000, "read", { label: "Read" });
    expect(f.steps.step("chat")).toEqual({ id: "read", kind: "reading", startedAt: 31_000, lastActivityAt: 31_000 });
  });

  it("sends a new step at once but its last-moved time at most once every 5 seconds per dog", () => {
    const f = fixture();
    f.step(10_000, "bash");
    expect(f.steps.due("chat")).toBe(true);
    expect(f.steps.step("chat")).toMatchObject({ id: "bash", lastActivityAt: 10_000 });
    expect(f.steps.due("chat")).toBe(false);
    f.append(11_000, "bash", "one");
    expect(f.steps.due("chat")).toBe(false);
    expect(f.steps.step("chat")).toMatchObject({ id: "bash", lastActivityAt: 10_000 });
    f.append(14_999, "bash", "two");
    expect(f.steps.due("chat")).toBe(false);
    expect(f.steps.step("chat")).toMatchObject({ id: "bash", lastActivityAt: 10_000 });
    f.at(15_000);
    expect(f.steps.due("chat")).toBe(true);
    expect(f.steps.step("chat")).toMatchObject({ id: "bash", lastActivityAt: 14_999 });
    f.append(16_000, "bash", "three");
    expect(f.steps.step("chat")).toMatchObject({ id: "bash", lastActivityAt: 14_999 });
    f.step(16_500, "read", { label: "Read" });
    expect(f.steps.due("chat")).toBe(true);
    expect(f.steps.step("chat")).toMatchObject({ id: "read", kind: "reading", lastActivityAt: 16_500 });
    f.step(16_600, "other-bash", {}, "other");
    expect(f.steps.due("other")).toBe(true);
    expect(f.steps.step("other")).toMatchObject({ id: "other-bash", lastActivityAt: 16_600 });
    f.at(17_000);
    expect(f.steps.due("chat")).toBe(false);
  });

  it("says a push is due when the run ends, and not again after that", () => {
    const f = fixture();
    f.step(1_000, "bash");
    f.steps.step("chat");
    f.send(1_500, { type: "turn.completed", ok: true });
    expect(f.steps.due("chat")).toBe(true);
    expect(f.steps.step("chat")).toBeNull();
    expect(f.steps.due("chat")).toBe(false);
  });

  it("says replying only under the reply's own id, so a message the engine has opened but not written is still working", () => {
    const f = fixture();
    f.step(1_000, "block", { kind: "message", label: "Message" });
    expect(liveStep(f.run())).toMatchObject({ id: "block", kind: "replying" });
    expect(f.steps.step("chat")).toEqual({ id: "block", kind: "working", startedAt: 1_000, lastActivityAt: 1_000 });
    f.words(1_200, "Here is ");
    expect(f.steps.due("chat")).toBe(true);
    expect(f.steps.step("chat")).toEqual({ id: "reply:chat:1200", kind: "replying", startedAt: 1_200, lastActivityAt: 1_200 });
  });

  it("says the dog is replying from its first written words, under the reply's own id, at once", () => {
    const f = fixture();
    f.send(1_000, { type: "turn.started" });
    f.steps.step("chat");
    f.words(1_400, "Here is ");
    expect(f.steps.due("chat")).toBe(true);
    expect(f.steps.step("chat")).toEqual({ id: "reply:chat:1400", kind: "replying", startedAt: 1_400, lastActivityAt: 1_400 });
    f.words(1_500, "what I found");
    expect(f.steps.due("chat")).toBe(false);
    expect(f.steps.step("chat")).toEqual({ id: "reply:chat:1400", kind: "replying", startedAt: 1_400, lastActivityAt: 1_400 });
  });

  it("shows the next step as soon as the reply stops, and a later reply under a new id, however soon", () => {
    const f = fixture();
    f.send(1_000, { type: "turn.started" });
    f.words(1_100, "Let me look.");
    expect(f.steps.step("chat")?.kind).toBe("replying");
    f.send(1_200, { type: "item.completed", itemType: "assistant_text", text: "Let me look." });
    f.step(1_300, "read", { label: "Read" });
    expect(f.steps.due("chat")).toBe(true);
    expect(f.steps.step("chat")).toMatchObject({ id: "read", kind: "reading" });
    f.step(1_400, "read", { label: "Read", state: "done", endedAt: 1_400 });
    f.words(1_500, "Found it.");
    expect(1_500 - 1_100).toBeLessThan(LIVE_STEP_THROTTLE_MS);
    expect(f.steps.due("chat")).toBe(true);
    expect(f.steps.step("chat")).toMatchObject({ id: "reply:chat:1500", kind: "replying", startedAt: 1_500 });
    f.send(1_600, { type: "item.completed", itemType: "assistant_text", text: "Found it." });
    f.send(1_700, { type: "turn.completed", ok: true });
    expect(f.steps.due("chat")).toBe(true);
    expect(f.steps.step("chat")).toBeNull();
  });

  it("leaves other chats on their own steps while one dog replies", () => {
    const f = fixture();
    f.step(1_000, "bash", {}, "other");
    f.words(1_100, "Sure");
    expect(f.steps.step("chat")?.kind).toBe("replying");
    expect(f.steps.step("other")).toMatchObject({ id: "bash", kind: "running" });
  });
});
