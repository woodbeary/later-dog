import type { DecisionRow } from "../decision-log.ts";
import { redactSecretsInText } from "../redact.ts";
import type { Message } from "../store.ts";
import { isPersonText } from "./rewind.ts";
import { maskValues } from "./vault-refs.ts";

export type Outcome = "approved" | "corrected";

export interface Example {
  threadId: string;
  askId: string;
  at: number;
  until: number;
  before: string;
  ask: string;
  reply: string;
  outcome: Outcome;
  correction?: string;
}

export interface MineChat {
  threadId: string;
  messages: readonly Message[];
}

export interface MineInput {
  botId: string;
  dogIds: ReadonlySet<string>;
  chats: readonly MineChat[];
  decisions: readonly DecisionRow[];
  fromOwner: (message: Message) => boolean;
  scrub: (text: string) => string;
}

export interface Split {
  older: Example[];
  held: Example[];
}

export interface Shortfall {
  examples: number;
  corrected: number;
  chats: number;
}

export type SplitResult = ({ ok: true } & Split) | ({ ok: false } & Shortfall);

export const MIN_OLDER = 6;
export const MIN_HELD = 4;
export const MIN_CORRECTED = 2;
export const MAX_OLDER = 24;
export const MAX_HELD = 12;

const ASK_CHARS = 1_200;
const REPLY_CHARS = 1_600;
const BEFORE_CHARS = 700;
const CORRECTION_CHARS = 600;
const MIN_SECRET_CHARS = 4;
const MIN_CONFIG_SECRET_CHARS = 8;

export type SpecializeRequest = "run" | "undo" | "check";

const SLASH = /^\/specialize(?:\s+(undo|check))?$/i;
const PLAIN_RUN = /^(?:please\s+)?(?:specialize\s+(?:this\s+dog|yourself)|learn\s+from\s+(?:my|your)\s+corrections)(?:\s+please)?[.!]?$/i;
const PLAIN_UNDO = /^(?:please\s+)?undo\s+(?:the\s+|that\s+)?specialization(?:\s+please)?[.!]?$/i;

export function specializeRequest(text: string): SpecializeRequest | null {
  const line = text.trim();
  const slash = SLASH.exec(line);
  if (slash) return (slash[1]?.toLowerCase() as "undo" | "check" | undefined) ?? "run";
  if (PLAIN_RUN.test(line)) return "run";
  if (PLAIN_UNDO.test(line)) return "undo";
  return null;
}

const SERVER_SEND = /^(?:inbox-|laterdog_|calendar_|late-question-)/;

export function isOwnerTurn(message: Message, fromOwner: (message: Message) => boolean): boolean {
  if (!isPersonText(message) || !message.text?.trim() || !message.sendId || SERVER_SEND.test(message.sendId)) return false;
  if (message.peerAsk || message.from || message.webhookPost || message.fyi || message.aside) return false;
  if (message.roomRequest || message.handoffId || message.ownersRoutine || message.via === "api") return false;
  return !specializeRequest(message.text) && fromOwner(message);
}

const CORRECTION = new RegExp(
  "^\\s*(?:" + [
    "(?:no|nope|nah)\\b(?!\\s+(?:problem|worries|thanks|thank you|rush|need))",
    "(?:that'?s|that is|this is) (?:not|wrong|incorrect)\\b",
    "(?:wrong|incorrect)\\b",
    "not (?:what|quite|that|like that)\\b",
    "(?:don'?t|do not) (?!worry\\b|mind\\b)",
    "stop \\w+ing\\b",
    "you (?:should(?:n'?t)?|didn'?t|did not|forgot|missed|were supposed|were meant)\\b",
    "i (?:said|meant|asked|told you)\\b",
    "actually,? (?:no\\b|not\\b|i (?:meant|wanted)\\b|that'?s\\b)",
    "instead\\b",
    "(?:try|do) (?:that |it |this )?again\\b",
    "redo\\b",
    "still (?:wrong|broken|not|doesn'?t|does not|the same)\\b",
    "(?:it|that|this) (?:still )?(?:doesn'?t|does not|didn'?t|did not) work\\b",
  ].join("|") + ")",
  "i",
);

const FILLER = "(?:(?:lol|haha|ok(?:ay)?|oh|wait|so|but|hm+|um+|uh+|yeah|sorry)\\b[,.!…]*\\s+){0,4}";
const ENDS = "(?=(?:[\\s,.…]+(?:lol|haha|tbh|though|tho|here|now|rn|either|at all)\\b){0,2}[\\s.,!?…😅🤔😕🙃😵🤨😬]*$)";
const ABOUT_THE_WORK = "(?= what (?:our goal|we'?re doing|we are doing|you'?re saying|(?:you|u) mean)\\b)";
const THAT_WAY = "(?:that way|this way|like (?:that|this))";

const PUSHBACK = new RegExp(
  "^\\s*" + FILLER + "(?:" + [
    "wdym\\b",
    "what do (?:you|u) mean(?: by (?:that|this))?" + ENDS,
    "(?:i (?:(?:still|really|just) )?(?:don'?t|do not) (?:(?:even|really) )?(?:follow|get|understand)|(?:i'?m|i am) (?:(?:still|really) )?not (?:understanding|following|getting))(?: (?:it|this|that|you|u))?(?:" + ENDS + "|" + ABOUT_THE_WORK + ")",
    "(?:(?:i'?m|i am) (?:(?:so|still|really|very) )?(?:confused|lost)|still (?:confused|lost))" + ENDS,
    "(?:that|this|it) (?:makes no sense|(?:still )?(?:doesn'?t|does not) (?:really )?(?:make (?:any )?sense|explain(?: (?:anything|much|it))?))" + ENDS,
    "maybe (?:you'?re|you are|u'?re|ur) (?:just )?(?:too (?:focused|narrow|fixated|literal|zoomed in)\\b|missing the point\\b|not (?:getting|understanding|following) (?:it|me|what)\\b|(?:wrong|overthinking (?:it|this)|misunderstanding(?: me)?)" + ENDS + ")",
    "why would (?:you|u) do (?:it|that|this)(?: (?:from|without|instead|as opposed)\\b|(?: " + THAT_WAY + ")?" + ENDS + ")",
    "why (?:did (?:you|u) (?:just |even )?(?:make|do|build|write) (?:it|that|this)|was (?:it|that|this) (?:done|made|built|written)) " + THAT_WAY + ENDS,
    "why did (?:you|u) (?:just |even )?(?:do|delete|remove|change|send|skip|ignore) (?:it|that|this|those|them)" + ENDS,
  ].join("|") + ")",
  "iu",
);

const NEGATIVE = ["👎", "❌", "🙅", "😡"];
const POSITIVE = ["👍", "❤", "🎉", "✅", "🔥", "💯"];

export function readsAsCorrection(text: string): boolean {
  return CORRECTION.test(text) || PUSHBACK.test(text.replaceAll("’", "'"));
}

function clip(text: string, limit: number): string {
  const trimmed = text.trim();
  return trimmed.length <= limit ? trimmed : `${trimmed.slice(0, limit)}…`;
}

function reacted(replies: readonly Message[], dogIds: ReadonlySet<string>, wanted: readonly string[]): string | undefined {
  return replies.flatMap((reply) => reply.reactions ?? [])
    .find((reaction) => !dogIds.has(reaction.by) && wanted.some((emoji) => reaction.emoji.startsWith(emoji)))?.emoji;
}

function isReply(message: Message, botId: string): boolean {
  return message.role === "bot" && message.kind === "text" && Boolean(message.text?.trim())
    && (!message.from || message.from.botId === botId) && !message.turnId?.startsWith(SPECIALIZE_TURN);
}

export const SPECIALIZE_TURN = "specialize-";

function examplesIn(chat: MineChat, input: MineInput): Example[] {
  const asks = chat.messages.flatMap((message, index) => isPersonText(message) ? [index] : []);
  const out: Example[] = [];
  const clean = (text: string, limit: number) => clip(input.scrub(text), limit);
  let before = "";
  for (const [position, start] of asks.entries()) {
    const ask = chat.messages[start]!;
    const next = asks[position + 1] === undefined ? undefined : chat.messages[asks[position + 1]!]!;
    const replies = chat.messages.slice(start + 1, asks[position + 1] ?? chat.messages.length).filter((message) => isReply(message, input.botId));
    const reply = replies.map((message) => message.text!.trim()).join("\n\n");
    const context = before;
    const owned = isOwnerTurn(ask, input.fromOwner);
    before = reply && owned ? `Ask: ${clean(ask.text ?? "", BEFORE_CHARS / 2)}\nReply: ${clean(reply, BEFORE_CHARS / 2)}` : "";
    if (!reply || !owned) continue;
    const followUp = next && isOwnerTurn(next, input.fromOwner) ? next : undefined;
    const decisions = input.decisions.filter((row) => {
      const at = Date.parse(row.at);
      return row.threadId === chat.threadId && (!row.botId || row.botId === input.botId) && at >= ask.at && at < (next?.at ?? Number.POSITIVE_INFINITY);
    });
    const thumbsDown = reacted(replies, input.dogIds, NEGATIVE);
    const refused = decisions.find((row) => row.decision === "user-denied" || row.decision === "user-undone");
    const correction = followUp && readsAsCorrection(followUp.text!) ? clean(followUp.text!, CORRECTION_CHARS)
      : thumbsDown ? `The owner reacted ${thumbsDown} to this reply.`
        : refused ? clean(`The owner ${refused.decision === "user-undone" ? "undid" : "declined"} an action in this turn: ${[refused.tool, refused.summary].filter(Boolean).join(" ")}`, CORRECTION_CHARS)
          : undefined;
    const approved = Boolean(followUp || reacted(replies, input.dogIds, POSITIVE) || decisions.some((row) => row.decision === "user-approved"));
    if (!correction && !approved) continue;
    out.push({
      threadId: chat.threadId,
      askId: ask.id,
      at: ask.at,
      until: Math.max(ask.at, ...replies.map((message) => message.at), followUp?.at ?? 0),
      before: context,
      ask: clean(ask.text!, ASK_CHARS),
      reply: clean(reply, REPLY_CHARS),
      outcome: correction ? "corrected" : "approved",
      ...(correction ? { correction } : {}),
    });
  }
  return out;
}

export function mineExamples(input: MineInput): Example[] {
  return input.chats.flatMap((chat) => examplesIn(chat, input)).sort((a, b) => a.at - b.at || a.askId.localeCompare(b.askId));
}

interface ChatSpan {
  start: number;
  end: number;
  examples: Example[];
}

function spans(examples: readonly Example[]): ChatSpan[] {
  return [...new Set(examples.map((example) => example.threadId))].map((threadId) => {
    const own = examples.filter((example) => example.threadId === threadId);
    return { start: Math.min(...own.map((example) => example.at)), end: Math.max(...own.map((example) => example.until)), examples: own };
  }).sort((a, b) => a.start - b.start);
}

const corrected = (examples: readonly Example[]) => examples.filter((example) => example.outcome === "corrected").length;

const enough = (examples: readonly Example[], minimum: number) => examples.length >= minimum && corrected(examples) >= MIN_CORRECTED;

function capped(examples: readonly Example[], limit: number): Example[] {
  const newest = [...examples].sort((a, b) => b.at - a.at);
  const wrong = newest.filter((example) => example.outcome === "corrected");
  const right = newest.filter((example) => example.outcome === "approved");
  const wrongTaken = wrong.slice(0, Math.max(Math.ceil(limit * 2 / 3), limit - right.length));
  return [...wrongTaken, ...right.slice(0, limit - wrongTaken.length)].sort((a, b) => a.at - b.at);
}

export function splitExamples(examples: readonly Example[]): SplitResult {
  const ordered = spans(examples);
  const target = Math.min(MAX_HELD, Math.max(MIN_HELD, Math.round(examples.length / 3)));
  let best: Split | undefined;
  for (let cut = ordered.length - 1; cut > 0; cut -= 1) {
    const held = ordered.slice(cut).flatMap((span) => span.examples);
    const older = ordered.slice(0, cut).filter((span) => span.end < ordered[cut]!.start).flatMap((span) => span.examples);
    if (!enough(held, MIN_HELD) || !enough(older, MIN_OLDER)) continue;
    if (!best || Math.abs(held.length - target) < Math.abs(best.held.length - target)) best = { older, held };
  }
  if (!best) return { ok: false, examples: examples.length, corrected: corrected(examples), chats: ordered.length };
  return { ok: true, older: capped(best.older, MAX_OLDER), held: capped(best.held, MAX_HELD) };
}

export function configSecrets(value: unknown, named = false, depth = 0): string[] {
  if (depth > 8) return [];
  if (typeof value === "string") return named && value.length >= MIN_CONFIG_SECRET_CHARS ? [value] : [];
  if (!value || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, entry]) =>
    configSecrets(entry, named || /key|token|secret|password|authorization|cookie|environment|headers/i.test(key), depth + 1));
}

export function scrubber(secrets: readonly string[]): (text: string) => string {
  const known = secrets.filter((value) => value.trim().length >= MIN_SECRET_CHARS);
  return (text) => redactSecretsInText(maskValues(text, known));
}
