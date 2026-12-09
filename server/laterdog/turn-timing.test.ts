import { describe, expect, it } from "vitest";
import type { RuntimeEvent } from "../../shared/runtime-events.ts";
import { createTurnTiming } from "./turn-timing.ts";

const base = { eventId: "e", provider: "claudeAgent", threadId: "t1", turnId: "u1", createdAt: "2026-10-24T00:00:00.000Z" };
const event = (fields: Record<string, unknown>) => ({ ...base, ...fields }) as RuntimeEvent;

function clocked() {
  const clock = { at: 0 };
  const lines: string[] = [];
  const notes: Array<[string, { fields?: Record<string, unknown> }]> = [];
  const timing = createTurnTiming({ log: (line) => lines.push(line), now: () => clock.at, note: (kind, details) => notes.push([kind, details]) });
  return { clock, lines, notes, timing, fields: () => notes.at(-1)?.[1].fields };
}

describe("reply timing", () => {
  it("logs when a reply started, was sent, first spoke, first showed and finished, counted from the person's message", () => {
    const { clock, lines, timing } = clocked();
    clock.at = 1_000;
    timing.asked("t1", "claudeAgent");
    clock.at += 2_400;
    timing.event(event({ type: "turn.started" }));
    timing.event(event({ type: "session.started", sessionId: null, model: "claude-sonnet-5" }));
    timing.promptSent("t1", { warm: true, effort: "high" });
    clock.at += 3_100;
    timing.event(event({ type: "content.delta", streamKind: "reasoning_text", delta: "thinking" }));
    clock.at += 900;
    timing.event(event({ type: "content.delta", streamKind: "assistant_text", delta: "Pong" }));
    timing.event(event({ type: "content.delta", streamKind: "assistant_text", delta: "!" }));
    clock.at += 300;
    timing.shown("t1");
    clock.at += 300;
    timing.event(event({ type: "turn.completed", ok: true }));
    expect(lines).toEqual(["reply timing (claudeAgent, claude-sonnet-5, warm): started 2.4 s, prompt sent 2.4 s, first words 6.4 s, first shown 6.7 s, done 7.0 s"]);
  });

  it("ignores turns nobody asked for here and says when a reply failed before any words", () => {
    const { clock, lines, timing } = clocked();
    timing.event(event({ type: "turn.completed", ok: true }));
    timing.asked("t1", "codex");
    clock.at += 30_000;
    timing.event(event({ type: "turn.completed", ok: false }));
    expect(lines).toEqual(["reply timing (codex): started never, prompt sent never, first words never, first shown never, done 30.0 s, failed"]);
  });

  it("journals where a reply's seconds went up to the moment the apps showed it, each mark once and in order", () => {
    const { clock, notes, timing } = clocked();
    timing.asked("t1", "claudeAgent", "heloc");
    clock.at = 200;
    timing.event(event({ type: "turn.started" }));
    timing.mark("t1", "engineReady");
    clock.at = 400;
    timing.promptSent("t1", { warm: false, effort: "medium" });
    clock.at = 2_100;
    timing.promptSent("t1", { warm: true, effort: "low" });
    timing.mark("t1", "engineReady");
    timing.event(event({ type: "session.started", sessionId: "s1", model: "claude-opus-5" }));
    clock.at = 3_000;
    timing.mark("t1", "modelAnswered");
    timing.event(event({ type: "item.updated", itemType: "reasoning", tokens: 40 }));
    timing.event(event({ type: "thread.token-usage.updated", input: 24_000, output: 10, cachedInput: 23_000, cachedWrite: 600, contextTokens: 24_600 }));
    clock.at = 3_500;
    timing.mark("t1", "engineReady");
    timing.mark("t1", "modelAnswered");
    timing.event(event({ type: "content.delta", streamKind: "reasoning_text", delta: "hm" }));
    clock.at = 5_200;
    timing.event(event({ type: "content.delta", streamKind: "assistant_text", delta: "Sure" }));
    clock.at = 6_000;
    timing.event(event({ type: "item.completed", itemType: "assistant_text", text: "Sure, on it." }));
    timing.shown("t1");
    timing.event(event({ type: "item.started", itemType: "tool", itemId: "i1" }));
    timing.held("t1", "hand-off");
    clock.at = 9_000;
    timing.shown("t1");
    timing.event(event({ type: "thread.token-usage.updated", input: 50_000, output: 80, cachedInput: 47_000, cachedWrite: 1_200, contextTokens: 26_000 }));
    timing.event(event({ type: "turn.completed", ok: true, providerInstanceId: "claude-adam" }));
    expect(notes).toEqual([["timing.reply", { threadId: "t1", botId: "heloc", fields: {
      engine: "claudeAgent", model: "claude-opus-5", effort: "medium", warm: false, account: "claude-adam",
      tools: 1, toolsBeforeText: 0, holdsBeforeText: 0, holdWhy: null, restart: null,
      started: 0.2, promptSent: 0.4, engineReady: 2.1, modelAnswered: 3, firstThinking: 3, firstWords: 5.2, firstShown: 6, done: 9, ok: true,
      promptTokens: 24_600, inputTokens: 50_000, cacheRead: 47_000, cacheWrite: 1_200,
    } }]]);
  });

  it("counts the tools and holds that came before any text, with the first hold's reason, and the turn's own token totals", () => {
    const { clock, fields, timing } = clocked();
    timing.asked("t1", "claudeAgent");
    timing.promptSent("t1", { warm: true });
    clock.at = 1_000;
    timing.mark("t1", "engineReady");
    timing.mark("t1", "modelAnswered");
    timing.event(event({ type: "item.started", itemType: "tool", itemId: "read" }));
    timing.held("t1", "reply-first");
    timing.event(event({ type: "item.started", itemType: "tool", itemId: "grep" }));
    timing.held("t1", "files");
    clock.at = 4_000;
    timing.event(event({ type: "item.completed", itemType: "assistant_text", text: "Looking now." }));
    timing.shown("t1");
    timing.event(event({ type: "item.started", itemType: "tool", itemId: "edit" }));
    timing.held("t1", "hand-off");
    timing.event(event({ type: "turn.completed", ok: true, usage: { input: 900, output: 30, cachedInput: 700 } }));
    expect(fields()).toMatchObject({ warm: true, effort: null, tools: 3, toolsBeforeText: 2, holdsBeforeText: 2, holdWhy: "reply-first",
      firstThinking: null, firstWords: 4, firstShown: 4, promptTokens: null, inputTokens: 900, cacheRead: 700, cacheWrite: null });
  });

  it("keeps nothing a driver marks before the person's message or before the prompt went out", () => {
    const { clock, fields, timing } = clocked();
    timing.promptSent("t1", { warm: true });
    timing.mark("t1", "engineReady");
    timing.held("t1", "reply-first");
    timing.shown("t1");
    timing.asked("t1", "codex");
    clock.at = 700;
    timing.mark("t1", "modelAnswered");
    timing.event(event({ type: "turn.completed", ok: false, stopReason: "engine_open_failed" }));
    expect(fields()).toMatchObject({ promptSent: null, engineReady: null, modelAnswered: null, firstShown: null, holdsBeforeText: 0, warm: null, done: 0.7, ok: false, stopReason: "engine_open_failed" });
  });

  it("keeps why the engine restarted before this prompt, and nothing a restart says after it went out", () => {
    const { fields, timing } = clocked();
    timing.asked("t1", "claudeAgent");
    timing.restarted("t1", "changed system, model");
    timing.promptSent("t1", { warm: false });
    timing.restarted("t1", "context reset");
    timing.event(event({ type: "turn.completed", ok: true }));
    expect(fields()).toMatchObject({ restart: "changed system, model", warm: false });
  });

  it("journals at most the diagnostics journal's 24 fields", () => {
    const { fields, timing } = clocked();
    timing.asked("t1", "claudeAgent");
    timing.event(event({ type: "turn.completed", ok: false, stopReason: "x".repeat(200) }));
    expect(Object.keys(fields()!).length).toBeLessThanOrEqual(24);
    expect(String(fields()!.stopReason)).toHaveLength(80);
  });
});
