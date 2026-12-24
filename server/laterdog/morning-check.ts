import { existsSync, readFileSync } from "node:fs";

import type { OptionCardData, WireMessage } from "../../shared/wire.ts";
import { writeFileAtomic } from "../atomic.ts";
import { cardNeed } from "./delegated-needs-you.ts";
import { MORNING_NOTE_TITLE, safeQuestion } from "./tap-labels.ts";

export const MORNING_CHECK_TICK_MS = 10 * 60_000;
export const QUIET_FROM_HOUR = 21;
export const QUIET_UNTIL_HOUR = 8;
export const STALE_CARD_MS = 24 * 60 * 60_000;
export const SILENCE_MS = 7 * 24 * 60 * 60_000;
export const MORNING_NOTE_ANSWER = "Not now";
export const LOW_DISK_BYTES = 5 * 1024 ** 3;

const LINES_SHOWN = 5;
const LABEL_LIMIT = 80;
const NOTES_KEPT = 7;

export interface WaitingCard { id: string; dog: string; label: string; at: number }
export interface LastRoutineRun { routineId: string; name: string; status: string }
export interface SignedOutAccount { id: string; name: string }

export interface MorningFacts {
  cards: readonly WaitingCard[];
  routines: readonly LastRoutineRun[];
  signedOut: readonly SignedOutAccount[];
  lowDisk: "computer" | "cloud" | null;
}

export interface Finding {
  key: string;
  line: string;
}

interface Note {
  threadId: string;
  messageId: string;
  keys: string[];
}

interface MorningState {
  day?: string;
  silenced: Record<string, number>;
  notes: Note[];
}

const short = (text: string) => {
  const safe = safeQuestion(text);
  return safe.length > LABEL_LIMIT ? `${safe.slice(0, LABEL_LIMIT - 1).trimEnd()}…` : safe;
};

export function morningFindings(facts: MorningFacts, now: number): Finding[] {
  return [
    ...facts.cards.filter((card) => now - card.at >= STALE_CARD_MS)
      .sort((a, b) => a.at - b.at)
      .map((card) => ({ key: `card:${card.id}`, line: `${card.dog} has been waiting more than a day for you: ${short(card.label)}` })),
    ...facts.routines.filter((run) => run.status === "failed" || run.status === "missed")
      .map((run) => ({ key: `routine:${run.routineId}`, line: `The routine “${short(run.name)}” ${run.status === "missed" ? "was missed" : "failed"} last time` })),
    ...facts.signedOut.map((account) => ({ key: `account:${account.id}`, line: `${account.name} is signed out` })),
    ...(facts.lowDisk ? [{ key: "disk", line: facts.lowDisk === "cloud" ? "Your Cloud is low on disk space" : "This computer is low on disk space" }] : []),
  ];
}

export function waitsForAnswer(message: WireMessage): boolean {
  const need = cardNeed(message);
  if (need) return need.status === "waiting";
  if (message.connector) return message.connector.status !== "connected" && !message.connector.dismissed;
  const card = message.card;
  return Boolean(card?.requestId && !card.answered && !card.dismissed && !card.expired);
}

export function quietHour(at: Date): boolean {
  const hour = at.getHours();
  return hour >= QUIET_FROM_HOUR || hour < QUIET_UNTIL_HOUR;
}

const dayOf = (at: Date) => `${at.getFullYear()}-${at.getMonth() + 1}-${at.getDate()}`;

export function morningCard(findings: readonly Finding[]): OptionCardData {
  const shown = findings.slice(0, LINES_SHOWN).map((finding) => (/[.?!…]$/.test(finding.line) ? finding.line : `${finding.line}.`));
  const more = findings.length - shown.length;
  return {
    title: MORNING_NOTE_TITLE,
    subtitle: [...shown, ...(more > 0 ? [`And ${more} more.`] : [])].join("\n"),
    options: [MORNING_NOTE_ANSWER],
    morningNote: true,
  };
}

export interface MorningCheckDeps {
  file: string;
  enabled(): boolean;
  facts(): MorningFacts | Promise<MorningFacts>;
  post(card: OptionCardData, text: string): { threadId: string; messageId: string } | null;
  now?: () => number;
}

function readState(file: string): MorningState {
  const empty: MorningState = { silenced: {}, notes: [] };
  if (!existsSync(file)) return empty;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<MorningState> | null;
    return {
      ...(typeof parsed?.day === "string" ? { day: parsed.day } : {}),
      silenced: parsed?.silenced && typeof parsed.silenced === "object" ? parsed.silenced : {},
      notes: Array.isArray(parsed?.notes) ? parsed.notes : [],
    };
  } catch {
    return empty;
  }
}

export function createMorningCheck(deps: MorningCheckDeps) {
  const now = deps.now ?? Date.now;
  let state: MorningState | null = null;
  let ticking = false;
  const load = () => (state ??= readState(deps.file));
  const save = () => writeFileAtomic(deps.file, `${JSON.stringify(load())}\n`, { mode: 0o600 });

  return {
    async tick(): Promise<boolean> {
      if (ticking || !deps.enabled()) return false;
      const at = now();
      const day = dayOf(new Date(at));
      if (quietHour(new Date(at)) || load().day === day) return false;
      ticking = true;
      try {
        const facts = await deps.facts();
        const current = load();
        current.silenced = Object.fromEntries(Object.entries(current.silenced).filter(([, until]) => until > at));
        const findings = morningFindings(facts, at).filter((finding) => !(finding.key in current.silenced));
        current.day = day;
        save();
        if (!findings.length) return false;
        const card = morningCard(findings);
        const posted = deps.post(card, `${card.title}. ${card.subtitle}`);
        if (!posted) return false;
        current.notes = [...current.notes, { ...posted, keys: findings.map((finding) => finding.key) }].slice(-NOTES_KEPT);
        save();
        return true;
      } finally {
        ticking = false;
      }
    },

    answeredBy(threadId: string, text: string, messages: readonly WireMessage[]): string | null {
      if (text.trim().toLowerCase() !== MORNING_NOTE_ANSWER.toLowerCase()) return null;
      const note = load().notes.findLast((entry) => entry.threadId === threadId);
      if (!note) return null;
      const index = messages.findIndex((message) => message.id === note.messageId);
      const card = messages[index]?.card;
      if (!card || card.answered || card.dismissed) return null;
      const spokenSince = messages.slice(index + 1).some((message) => message.kind !== "activity" && message.kind !== "routine.run");
      return spokenSince ? null : note.messageId;
    },

    notNow(threadId: string, messageId: string): boolean {
      const note = load().notes.find((entry) => entry.threadId === threadId && entry.messageId === messageId);
      if (!note) return false;
      for (const key of note.keys) load().silenced[key] = now() + SILENCE_MS;
      save();
      return true;
    },
  };
}
