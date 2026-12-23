import { join } from "node:path";

import { redactSecretsInText } from "../../shared/redact.ts";
import type { WireMessage } from "../../shared/wire.ts";
import { monthLedger, readMonthRows } from "./month-ledger.ts";

export const TAP_LABELS_DIR = "tap-labels";
export const TAP_QUESTION_LIMIT = 400;
export const MORNING_NOTE_TITLE = "Morning check";

export type TapAnswer = "approve" | "not-now";
export type TapKind = "approval" | "secret" | "connector" | "secure-form" | "sign-in" | "takeover" | "morning-check";

export interface TapQuestion {
  kind: TapKind;
  question: string;
  tool?: string;
}

export interface TapLabel extends TapQuestion {
  at: string;
  answer: TapAnswer;
  botId?: string;
  threadId?: string;
}

const URL_TAIL = /(\bhttps?:\/\/[^\s?#"'<>]+)[?#][^\s"'<>]*/gi;

export function safeQuestion(text: string): string {
  return redactSecretsInText(text.replace(URL_TAIL, "$1")).replace(/\s+/g, " ").trim().slice(0, TAP_QUESTION_LIMIT);
}

export function tapQuestion(message: WireMessage): TapQuestion | null {
  const asked = (kind: TapKind, ...parts: Array<string | undefined>): TapQuestion => ({ kind, question: safeQuestion(parts.filter(Boolean).join(": ")) });
  if (message.secureForm) return asked("secure-form", message.secureForm.title, message.secureForm.host);
  if (message.secret) return asked("secret", message.secret.label);
  if (message.connector) return asked("connector", "Connect", message.connector.label);
  const card = message.card;
  if (!card) return null;
  if (card.deviceApproval) return asked("sign-in", `Approve ${card.deviceApproval.service} sign-in`);
  if (card.takeoverRequest) return asked("takeover", card.takeoverRequest.step);
  if (!card.requestId && card.title === MORNING_NOTE_TITLE) return asked("morning-check", card.title, card.subtitle);
  return { ...asked("approval", card.title, card.subtitle), ...(card.tool ? { tool: card.tool } : {}) };
}

export function answerOnCard(card: NonNullable<WireMessage["card"]>): TapAnswer | null {
  if (card.answered === "allow") return "approve";
  if (card.answered === "deny") return "not-now";
  if (!card.answered && card.dismissed) return "not-now";
  return null;
}

export function answerInWords(body: { answered?: unknown; dismissed?: unknown }): TapAnswer | null {
  if (typeof body.answered === "string") {
    const said = body.answered.trim().toLowerCase();
    if (said === "approve" || said === "allow") return "approve";
    return said === "not now" || said === "deny" ? "not-now" : null;
  }
  return body.dismissed === true ? "not-now" : null;
}

export function tapLabelsDir(dataDir: string): string {
  return join(dataDir, TAP_LABELS_DIR);
}

export function readTapLabels(dataDir: string): TapLabel[] {
  return readMonthRows<TapLabel>(tapLabelsDir(dataDir));
}

export function createTapLabels(deps: { dir: string; now?: () => number }) {
  const now = deps.now ?? Date.now;
  const ledger = monthLedger<TapLabel>(deps.dir, now);
  return {
    record(answer: TapAnswer, message: WireMessage, about: { botId?: string; threadId?: string } = {}): void {
      const question = tapQuestion(message);
      if (!question) return;
      const botId = message.from?.botId ?? about.botId;
      ledger.append({
        at: new Date(now()).toISOString(),
        answer,
        ...question,
        ...(botId ? { botId } : {}),
        ...(about.threadId ? { threadId: about.threadId } : {}),
      });
    },
    rows: () => ledger.read(),
  };
}

export type TapLabels = ReturnType<typeof createTapLabels>;
