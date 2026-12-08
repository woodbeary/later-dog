import type { WireMessage } from "../../shared/wire.ts";
import { noteDiagnostic } from "./diagnostics-journal.ts";

export type NudgeAsk = "status" | "continue";

export interface NudgeFacts {
  quietMs: number | null;
  sinceAskMs: number | null;
  dogAsked: boolean;
}

export interface NudgeSend {
  botId?: string;
  groupId?: string;
  threadId: string;
  text: string;
  messages: readonly Pick<WireMessage, "role" | "kind" | "text" | "attachments" | "at">[];
  turnRunning: boolean;
  helpersRunning: number;
  now?: number;
}

const NUDGE_MAX_CHARS = 80;
const NUDGE_WORDS_KEPT = 40;

const STATUS_ASKS = new Set([
  "well", "so", "and", "status", "update", "updates", "any update", "any updates", "any news", "news", "progress",
  "any progress", "eta", "ping", "you there", "still there", "are you there", "are you still there", "still working",
  "still going", "still on it", "are you still working", "are you still going", "are you still on it", "you still working",
  "how's it going", "how is it going", "how's it coming", "how's it coming along", "how is it coming along", "how far along",
  "where are we", "where are we at", "what's the status", "what is the status", "status update", "done yet", "finished yet",
  "are you done", "all done", "did it work", "any luck", "stuck", "you stuck", "are you stuck", "you good", "still alive",
  "hello", "hey", "hi", "yo",
]);
const ASKS_ONLY_AS_QUESTION = new Set(["hello", "hey", "hi", "yo"]);
const CARRY_ON = /^(?:(?:ok|okay|yes|yeah|please|pls|now)[ ,]+)?(?:continue|keep going|keep working|keep at it|carry on|go on|proceed|resume)\b/;

function plainWords(text: string): string {
  return text.toLowerCase().replace(/[‘’]/g, "'").replace(/\s+/g, " ").trim();
}

export function nudgeAsk(text: string): NudgeAsk | null {
  const words = plainWords(text);
  if (!words || words.length > NUDGE_MAX_CHARS) return null;
  if (/^[?!. ]+$/.test(words)) return words.includes("?") ? "status" : null;
  const first = words.split("?")[0]!.replace(/[!.…, ]+$/u, "");
  const asked = words.includes("?");
  if (STATUS_ASKS.has(first) && (asked || !ASKS_ONLY_AS_QUESTION.has(first))) return "status";
  return CARRY_ON.test(words) ? "continue" : null;
}

function dogSaid(message: NudgeSend["messages"][number]): boolean {
  return message.role === "bot" && message.kind === "text" && Boolean(message.text?.trim() || message.attachments?.length);
}

export function nudgeFacts(messages: NudgeSend["messages"], now: number): NudgeFacts {
  let lastDog: NudgeSend["messages"][number] | undefined;
  let lastAsk: NudgeSend["messages"][number] | undefined;
  for (const message of messages) {
    if (dogSaid(message) && (!lastDog || message.at >= lastDog.at)) lastDog = message;
    if (message.role === "user" && message.kind === "text" && (!lastAsk || message.at >= lastAsk.at)) lastAsk = message;
  }
  return {
    quietMs: lastDog ? Math.max(0, now - lastDog.at) : null,
    sinceAskMs: lastAsk ? Math.max(0, now - lastAsk.at) : null,
    dogAsked: Boolean(lastDog && (!lastAsk || lastDog.at >= lastAsk.at) && /\?\s*$/.test(lastDog.text?.trim() ?? "")),
  };
}

export function noteNudge(send: NudgeSend): NudgeAsk | null {
  const ask = nudgeAsk(send.text);
  if (!ask) return null;
  const facts = nudgeFacts(send.messages, send.now ?? Date.now());
  if (facts.sinceAskMs === null) return null;
  noteDiagnostic("nudge", {
    ...(send.botId ? { botId: send.botId } : {}),
    threadId: send.threadId,
    note: ask === "status" ? "the person asked for news" : "the person asked the dog to carry on",
    fields: {
      ask,
      words: plainWords(send.text).slice(0, NUDGE_WORDS_KEPT),
      quietMs: facts.quietMs,
      sinceAskMs: facts.sinceAskMs,
      dogAsked: facts.dogAsked,
      turnRunning: send.turnRunning,
      helpersRunning: send.helpersRunning,
      ...(send.groupId ? { groupId: send.groupId } : {}),
    },
  });
  return ask;
}
