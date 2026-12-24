import type { RoutineRunCardData } from "../../shared/routine-run.ts";
import type { WireMessage } from "../../shared/wire.ts";
import type { WakeVerdict } from "./wake-journal.ts";

export type GateVerdict = "wake" | "skip" | "ask";

export interface Gate {
  verdict: GateVerdict;
  rule: string;
}

export interface RoutineWakeFacts {
  trigger: "schedule" | "manual" | "webhook";
  personStarted: boolean;
  previous?: { status: string; finishedAt?: number };
  messages: readonly WireMessage[];
}

export interface LetterWakeFacts {
  text: string;
  wantsReply: boolean;
  personAsked: boolean;
}

export const WAKE_GATE_QUESTION =
  "A scheduled job is due for an assistant, and nothing new has been written in its conversation since the job last ran. Answer yes if running the job could still find something new or do something useful: it looks at anything outside the conversation (the web, email, files, a repository, a calendar, a computer, any service), or it tells or reminds the person of something on a schedule. Answer no only if the job does nothing but react to new messages in this conversation.";

export const WAKE_GATE_CONFIDENT_NO = 0.1;
export const QUIET_RUN_NOTE = "Nothing new since the last run, so the dog was not woken.";
const INSTRUCTIONS_LIMIT = 4_000;
const NAME_LIMIT = 200;

const wake = (rule: string): Gate => ({ verdict: "wake", rule });

const NOT_NEWS: ReadonlySet<WireMessage["kind"]> = new Set<WireMessage["kind"]>(["activity", "routine.run", "compaction", "digest", "screen"]);

export function newSince(messages: readonly WireMessage[], since: number): number {
  let count = 0;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.at <= since) break;
    if (!NOT_NEWS.has(message.kind)) count += 1;
  }
  return count;
}

export function routineWakeGate(facts: RoutineWakeFacts): Gate {
  if (facts.personStarted || facts.trigger === "manual") return wake("person-asked");
  if (facts.trigger === "webhook") return wake("something-arrived");
  const previous = facts.previous;
  if (!previous) return wake("first-run");
  if (previous.status !== "completed" || previous.finishedAt === undefined) return wake("last-run-did-not-finish");
  if (newSince(facts.messages, previous.finishedAt) > 0) return wake("something-new");
  return { verdict: "ask", rule: "nothing-new-here" };
}

const ACKNOWLEDGMENT =
  "(?:ok(?:ay)?|k|thanks(?: (?:so|very) much)?|thank you(?: (?:so|very) much)?|thx|ty|cheers|got it|gotcha|noted|received|understood|acknowledged|roger(?: that)?|sounds good|you(?:'|’)?re welcome|youre welcome|no problem|np)";
const ONLY_ACKNOWLEDGMENTS = new RegExp(`^(?:(?:great|perfect|awesome|nice|cool)[\\s,.!-]+)?${ACKNOWLEDGMENT}(?:[\\s,.!;-]+${ACKNOWLEDGMENT})*[\\s.!]*$`, "i");

export function onlyAcknowledges(text: string): boolean {
  const words = text.replace(/[\p{Extended_Pictographic}\u{FE0F}]/gu, "").trim();
  return words.length > 0 && words.length <= 60 && ONLY_ACKNOWLEDGMENTS.test(words);
}

export function letterWakeGate(facts: LetterWakeFacts): Gate {
  if (facts.personAsked) return wake("person-asked");
  if (facts.wantsReply) return wake("reply-wanted");
  if (onlyAcknowledges(facts.text)) return { verdict: "skip", rule: "only-a-thank-you" };
  return wake("something-new");
}

export async function settleRoutineGate(
  gate: Gate,
  job: { name: string; instructions: string },
  ask: (state: { job_name: string; instructions: string }, question: string) => Promise<number | null>,
): Promise<Gate> {
  if (gate.verdict !== "ask") return gate;
  if (job.instructions.length > INSTRUCTIONS_LIMIT) return wake("instructions-too-long");
  const chance = await ask({ job_name: job.name.slice(0, NAME_LIMIT), instructions: job.instructions }, WAKE_GATE_QUESTION).catch(() => null);
  if (chance === null) return wake("no-decision");
  return chance <= WAKE_GATE_CONFIDENT_NO ? { verdict: "skip", rule: "nothing-to-check" } : wake("may-find-news");
}

export function markNotWoken(card: RoutineRunCardData, skippedNow: boolean, placed?: RoutineRunCardData): boolean {
  const skipped = skippedNow || placed?.notWoken === true;
  if (skipped && card.status === "completed") {
    card.notWoken = true;
    card.summary = QUIET_RUN_NOTE;
  }
  return skipped;
}

export function shadowVerdict(gate: Gate): WakeVerdict {
  if (gate.verdict === "skip") return "would-skip";
  return gate.verdict === "ask" ? "would-ask" : "woke";
}
