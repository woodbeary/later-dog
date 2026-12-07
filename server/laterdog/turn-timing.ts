import type { RuntimeEvent } from "../../shared/runtime-events.ts";
import { noteDiagnostic, type DiagnosticDetails } from "./diagnostics-journal.ts";

const KEPT_TURNS = 200;

export const REPLY_TIMING_KIND = "timing.reply";

interface Timing {
  engine: string;
  botId?: string;
  asked: number;
  started?: number;
  firstWords?: number;
  model?: string;
  tools: number;
}

const after = (from: number, at: number | undefined) => (at === undefined ? "never" : `${((at - from) / 1000).toFixed(1)} s`);
const seconds = (from: number, at: number | undefined) => (at === undefined ? null : Math.round((at - from) / 100) / 10);

export function createTurnTiming(options: { log: (line: string) => void; now?: () => number; note?: (kind: string, details: DiagnosticDetails) => void }) {
  const now = options.now ?? Date.now;
  const note = options.note ?? noteDiagnostic;
  const turns = new Map<string, Timing>();
  return {
    asked(threadId: string, engine: string, botId?: string): void {
      turns.delete(threadId);
      turns.set(threadId, { engine, asked: now(), tools: 0, ...(botId ? { botId } : {}) });
      if (turns.size > KEPT_TURNS) turns.delete(turns.keys().next().value!);
    },
    event(event: RuntimeEvent): void {
      const timing = turns.get(event.threadId);
      if (!timing) return;
      if (event.type === "turn.started") timing.started ??= now();
      else if (event.type === "session.started" && event.model) timing.model = event.model;
      else if (event.type === "item.started" && event.itemType === "tool") timing.tools += 1;
      else if ((event.type === "content.delta" && event.streamKind === "assistant_text") || (event.type === "item.completed" && event.itemType === "assistant_text")) {
        timing.firstWords ??= now();
      } else if (event.type === "turn.completed") {
        turns.delete(event.threadId);
        const done = now();
        options.log(`reply timing (${timing.engine}${timing.model ? `, ${timing.model}` : ""}): started ${after(timing.asked, timing.started)}, first words ${after(timing.asked, timing.firstWords)}, done ${after(timing.asked, done)}${event.ok ? "" : ", failed"}`);
        note(REPLY_TIMING_KIND, {
          threadId: event.threadId,
          ...(timing.botId ? { botId: timing.botId } : {}),
          fields: {
            engine: timing.engine,
            model: timing.model ?? null,
            account: event.providerInstanceId ?? null,
            tools: timing.tools,
            started: seconds(timing.asked, timing.started),
            firstWords: seconds(timing.asked, timing.firstWords),
            done: seconds(timing.asked, done) ?? 0,
            ok: event.ok,
            ...(event.stopReason ? { stopReason: event.stopReason.slice(0, 80) } : {}),
          },
        });
      }
    },
  };
}
