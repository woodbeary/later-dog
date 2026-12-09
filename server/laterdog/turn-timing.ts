import type { RuntimeEvent } from "../../shared/runtime-events.ts";
import { noteDiagnostic, type DiagnosticDetails, type DiagnosticFields } from "./diagnostics-journal.ts";

const KEPT_TURNS = 200;

export const REPLY_TIMING_KIND = "timing.reply";

export type EngineMark = "engineReady" | "modelAnswered";

export interface PromptSent {
  warm: boolean;
  effort?: string;
}

interface Timing {
  engine: string;
  botId?: string;
  asked: number;
  started?: number;
  promptSent?: number;
  warm?: boolean;
  effort?: string;
  engineReady?: number;
  modelAnswered?: number;
  firstThinking?: number;
  firstWords?: number;
  firstShown?: number;
  model?: string;
  tools: number;
  toolsBeforeText: number;
  holdsBeforeText: number;
  holdWhy?: string;
  restart?: string;
  promptTokens?: number;
  usage?: { input: number; cachedInput?: number; cachedWrite?: number };
}

const after = (from: number, at: number | undefined) => (at === undefined ? "never" : `${((at - from) / 1000).toFixed(1)} s`);
const seconds = (from: number, at: number | undefined) => (at === undefined ? null : Math.round((at - from) / 100) / 10);

function replyFields(timing: Timing, event: Extract<RuntimeEvent, { type: "turn.completed" }>, done: number): DiagnosticFields {
  const usage = event.usage ?? timing.usage;
  const at = (moment: number | undefined) => seconds(timing.asked, moment);
  return {
    engine: timing.engine,
    model: timing.model ?? null,
    effort: timing.effort ?? null,
    warm: timing.warm ?? null,
    account: event.providerInstanceId ?? null,
    tools: timing.tools,
    toolsBeforeText: timing.toolsBeforeText,
    holdsBeforeText: timing.holdsBeforeText,
    holdWhy: timing.holdWhy ?? null,
    restart: timing.restart ?? null,
    started: at(timing.started),
    promptSent: at(timing.promptSent),
    engineReady: at(timing.engineReady),
    modelAnswered: at(timing.modelAnswered),
    firstThinking: at(timing.firstThinking),
    firstWords: at(timing.firstWords),
    firstShown: at(timing.firstShown),
    done: at(done) ?? 0,
    ok: event.ok,
    promptTokens: timing.promptTokens ?? null,
    inputTokens: usage?.input ?? null,
    cacheRead: usage?.cachedInput ?? null,
    cacheWrite: usage?.cachedWrite ?? null,
    ...(event.stopReason ? { stopReason: event.stopReason.slice(0, 80) } : {}),
  };
}

export function createTurnTiming(options: { log: (line: string) => void; now?: () => number; note?: (kind: string, details: DiagnosticDetails) => void }) {
  const now = options.now ?? Date.now;
  const note = options.note ?? noteDiagnostic;
  const turns = new Map<string, Timing>();
  const sent = (threadId: string) => {
    const timing = turns.get(threadId);
    return timing?.promptSent === undefined ? undefined : timing;
  };
  return {
    asked(threadId: string, engine: string, botId?: string): void {
      turns.delete(threadId);
      turns.set(threadId, { engine, asked: now(), tools: 0, toolsBeforeText: 0, holdsBeforeText: 0, ...(botId ? { botId } : {}) });
      if (turns.size > KEPT_TURNS) turns.delete(turns.keys().next().value!);
    },
    promptSent(threadId: string, prompt: PromptSent): void {
      const timing = turns.get(threadId);
      if (!timing || timing.promptSent !== undefined) return;
      timing.promptSent = now();
      timing.warm = prompt.warm;
      if (prompt.effort) timing.effort = prompt.effort;
    },
    mark(threadId: string, mark: EngineMark): void {
      const timing = sent(threadId);
      if (!timing || timing[mark] !== undefined) return;
      timing[mark] = now();
    },
    held(threadId: string, why: string): void {
      const timing = turns.get(threadId);
      if (!timing || timing.firstWords !== undefined) return;
      timing.holdsBeforeText += 1;
      timing.holdWhy ??= why;
    },
    restarted(threadId: string, why: string): void {
      const timing = turns.get(threadId);
      if (timing && timing.promptSent === undefined) timing.restart = why.slice(0, 80);
    },
    shown(threadId: string): void {
      const timing = turns.get(threadId);
      if (timing) timing.firstShown ??= now();
    },
    event(event: RuntimeEvent): void {
      const timing = turns.get(event.threadId);
      if (!timing) return;
      if (event.type === "turn.started") timing.started ??= now();
      else if (event.type === "session.started" && event.model) timing.model = event.model;
      else if (event.type === "item.started" && event.itemType === "tool") {
        timing.tools += 1;
        if (timing.firstWords === undefined) timing.toolsBeforeText += 1;
      } else if ((event.type === "content.delta" && event.streamKind === "reasoning_text") || ((event.type === "item.started" || event.type === "item.updated") && event.itemType === "reasoning")) {
        timing.firstThinking ??= now();
      } else if ((event.type === "content.delta" && event.streamKind === "assistant_text") || (event.type === "item.completed" && event.itemType === "assistant_text")) {
        timing.firstWords ??= now();
      } else if (event.type === "thread.token-usage.updated") {
        timing.promptTokens ??= event.contextTokens;
        timing.usage = { input: event.input, cachedInput: event.cachedInput, cachedWrite: event.cachedWrite };
      } else if (event.type === "turn.completed") {
        turns.delete(event.threadId);
        const done = now();
        options.log(`reply timing (${timing.engine}${timing.model ? `, ${timing.model}` : ""}${timing.warm === undefined ? "" : timing.warm ? ", warm" : ", cold"}): started ${after(timing.asked, timing.started)}, prompt sent ${after(timing.asked, timing.promptSent)}, first words ${after(timing.asked, timing.firstWords)}, first shown ${after(timing.asked, timing.firstShown)}, done ${after(timing.asked, done)}${event.ok ? "" : ", failed"}`);
        note(REPLY_TIMING_KIND, {
          threadId: event.threadId,
          ...(timing.botId ? { botId: timing.botId } : {}),
          fields: replyFields(timing, event, done),
        });
      }
    },
  };
}

export type TurnTiming = ReturnType<typeof createTurnTiming>;

export const replyTiming: TurnTiming = createTurnTiming({ log: (line) => console.log(line) });
