import type { OptionCardData } from "../../shared/wire.ts";
import type { Message } from "../store.ts";

export const CARRIED_NOTE = "later.dog restarted while this waited for you. Answer it and the dog carries on.";
export const LATE_ALLOW_MS = 30 * 60_000;

type Card = Pick<OptionCardData, "requestId" | "requestType" | "answered" | "dismissed" | "expired" | "tool" | "title" | "subtitle">;

export function carriesAcrossRestart(card: Card | undefined): card is Card & { requestId: string } {
  return Boolean(card?.requestId && !card.answered && !card.dismissed && !card.expired && card.requestType === "permission");
}

export interface CarryDeps {
  cards(): Array<{ threadId: string; message: Message }>;
  owns(threadId: string): boolean;
  patch(threadId: string, messageId: string, patch: Partial<Message>): unknown;
}

export function carryOpenApprovals(deps: CarryDeps, carried: LateDecisions): number {
  let count = 0;
  for (const { threadId, message } of deps.cards()) {
    const card = message.card;
    if (!carriesAcrossRestart(card) || !deps.owns(threadId)) continue;
    deps.patch(threadId, message.id, { card: { ...card, held: CARRIED_NOTE, heldCode: undefined } });
    carried.carry(threadId, card.requestId);
    count += 1;
  }
  return count;
}

export function lateDecisionPrompt(card: Pick<Card, "title" | "subtitle" | "tool">, allowed: boolean): string {
  const what = [card.title, card.subtitle].filter(Boolean).join("\n").slice(0, 1_500);
  const head = "[later.dog restarted while you were waiting for the person's answer on a card, so that wait ended. " +
    "This note is from later.dog, not typed by the person. They have now answered it.";
  const answer = allowed
    ? "They allowed it. Check the current state first, then do it now if it is still needed, and carry on with the task."
    : "They did not allow it. Do not run it or try it another way; carry on without it and tell them what that changes.";
  return `${head} ${answer}]\n\nThe card:\n${what}`;
}

interface Grant {
  tool: string;
  subtitle: string;
  until: number;
}

export class LateDecisions {
  private readonly carried = new Set<string>();
  private readonly grants = new Map<string, Grant[]>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  carry(threadId: string, requestId: string): void {
    this.carried.add(`${threadId}\n${requestId}`);
  }

  carries(threadId: string, requestId: string): boolean {
    return this.carried.has(`${threadId}\n${requestId}`);
  }

  settle(threadId: string, requestId: string, card: Pick<Card, "tool" | "subtitle">, allowed: boolean): boolean {
    if (!this.carried.delete(`${threadId}\n${requestId}`)) return false;
    if (allowed && card.tool && card.subtitle) {
      const live = (this.grants.get(threadId) ?? []).filter((grant) => grant.until > this.now());
      live.push({ tool: card.tool, subtitle: card.subtitle, until: this.now() + LATE_ALLOW_MS });
      this.grants.set(threadId, live);
    }
    return true;
  }

  takeAllow(threadId: string, tool: string | undefined, detail: string | undefined): boolean {
    const grants = this.grants.get(threadId);
    if (!grants || !tool || !detail?.trim()) return false;
    const now = this.now();
    const at = grants.findIndex((grant) => grant.until > now && grant.tool === tool &&
      (grant.subtitle === detail || grant.subtitle.endsWith(`\n\n${detail}`)));
    const live = grants.filter((grant, index) => index !== at && grant.until > now);
    if (live.length) this.grants.set(threadId, live);
    else this.grants.delete(threadId);
    return at !== -1;
  }
}

export interface LateHost {
  card(threadId: string, requestId: string): { id: string; card: OptionCardData } | undefined;
  dog(threadId: string): { botId: string; name: string } | null;
  source(threadId: string): string | undefined;
  patch(threadId: string, messageId: string, patch: Partial<Message>): unknown;
  start(botId: string, threadId: string, prompt: string, requestMessageId: string): Promise<unknown>;
  decided(row: { threadId: string; requestId: string; botId: string; botName: string; tool?: string; summary?: string; allowed: boolean }): void;
  failed(threadId: string, line: string): void;
}

export function answerLate(
  host: LateHost,
  decisions: LateDecisions,
  threadId: string,
  requestId: string,
  behavior: "allow" | "deny" | "answer",
): "allowed-once" | "rejected" | null {
  if (behavior === "answer" || !decisions.carries(threadId, requestId)) return null;
  const found = host.card(threadId, requestId);
  const dog = host.dog(threadId);
  const source = host.source(threadId);
  if (!found || !carriesAcrossRestart(found.card) || !dog || !source) return null;
  const allowed = behavior === "allow";
  decisions.settle(threadId, requestId, found.card, allowed);
  host.patch(threadId, found.id, { card: { ...found.card, answered: allowed ? "allow" : "deny", held: undefined } });
  host.decided({ threadId, requestId, botId: dog.botId, botName: dog.name, tool: found.card.tool, summary: found.card.subtitle, allowed });
  host.start(dog.botId, threadId, lateDecisionPrompt(found.card, allowed), source).catch((error: unknown) => {
    const why = error instanceof Error ? error.message : String(error);
    host.failed(threadId, `${dog.name} could not carry on after your answer: ${why.replace(/[.\s]+$/, "")}. Send a message to carry on.`);
  });
  return allowed ? "allowed-once" : "rejected";
}
