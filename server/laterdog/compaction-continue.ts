import { failedTurnTool } from "../../shared/failed-turn.ts";
export const CARRY_ON_AFTER_COMPACTION =
  "later.dog: this chat was just summarized to make room, and the job is not over. Carry on with it in this same turn from where you were, " +
  "without redoing finished work. Never stop, report partly done or move the work to a fresh chat because the chat is long: it is summarized again whenever it fills.";

export const CONTINUE_AFTER_CONTEXT =
  "[later.dog note, not typed by the person: your last turn stopped because this chat outgrew the model's context. " +
  "The chat now starts fresh from a summary of the earlier conversation. Anything that turn already did (files written, commands run) is still in place. " +
  "First check the current state, then carry on with the same job from where it stopped without redoing finished work. There is no need to mention it.]";

export const CONTEXT_CARRY_TRIES = 2;

export const START_FRESH_NOTE =
  "[later.dog note, not typed by the person: the last request outgrew the model's context even after the chat was summarized twice, so the person chose to start fresh. " +
  "This chat now starts from a summary of the whole conversation, that request included. Anything already done (files written, commands run) is still in place. " +
  "First check the current state, then carry on with that request in smaller steps: read big files and long outputs in parts instead of all at once.]";

export const START_FRESH_LINE = "This chat outgrew the model's context, even after it was summarized twice. Start fresh from a summary of the chat to carry on.";
export const STARTING_FRESH_LINE = "recovery: Starting fresh from a summary of this chat.";

export interface StartFreshTool {
  name: string;
  ok: false;
  startFresh: { requestMessageId?: string };
}

export function startFreshTool(requestMessageId: string | undefined): StartFreshTool {
  return { name: failedTurnTool(START_FRESH_LINE, { written: true }).name, ok: false, startFresh: requestMessageId ? { requestMessageId } : {} };
}

export interface FreshRow {
  id: string;
  role: string;
  kind: string;
  tool?: { startFresh?: { requestMessageId?: string } };
}

export type FreshCheck = { ok: true; requestMessageId?: string } | { ok: false; status: 404 | 409; error: string };

export function checkStartFresh(path: readonly FreshRow[], messageId: unknown, busy: boolean): FreshCheck {
  if (busy) return { ok: false, status: 409, error: "This dog is still working." };
  const at = path.findIndex((message) => message.id === messageId);
  const row = at === -1 ? undefined : path[at];
  if (!row?.tool?.startFresh) return { ok: false, status: 404, error: "There is nothing to start fresh from here." };
  if (path.slice(at + 1).some((message) => message.role === "user")) return { ok: false, status: 409, error: "This chat has moved on since. Send a message to carry on." };
  return { ok: true, requestMessageId: row.tool.startFresh.requestMessageId };
}

const OVERFLOW = [
  /prompt is too long/i,
  /context[_ ]length[_ ]exceeded/i,
  /maximum context length/i,
  /exceeds? (?:the )?(?:model'?s? )?(?:maximum )?context (?:window|limit|length)/i,
  /input (?:is )?too long for (?:the )?(?:model|context)/i,
  /context window (?:is )?(?:full|exceeded)/i,
  /ran out of room in the model'?s context window/i,
];

export function afterCompaction(context: string | undefined): string {
  return [context?.trim(), CARRY_ON_AFTER_COMPACTION].filter(Boolean).join("\n\n");
}

export function contextOverflowed(stopReason: string | null | undefined): boolean {
  return typeof stopReason === "string" && OVERFLOW.some((pattern) => pattern.test(stopReason));
}

export interface EndedTurn {
  type: string;
  threadId: string;
  ok?: boolean;
  stopReason?: string | null;
}

export interface KeptTurn {
  requestMessageId?: string;
  rerun?: (continuation: string | null) => Promise<unknown>;
}

export interface CarryOnSteps {
  take: () => KeptTurn | undefined;
  rewind: () => void;
  notice: (line: string) => void;
  failed: (error: unknown) => void;
}

export interface ContextCarryHooks {
  offer?: (threadId: string, requestMessageId: string | undefined) => void;
}

export class ContextCarryOn {
  readonly #tries = new Map<string, number>();
  readonly #overflowed = new Set<string>();
  readonly #offered = new Set<string>();
  readonly #max: number;
  readonly #hooks: ContextCarryHooks;

  constructor(max = CONTEXT_CARRY_TRIES, hooks: ContextCarryHooks = {}) {
    this.#max = max;
    this.#hooks = hooks;
  }

  note(threadId: string, message: string | null | undefined): void {
    if (contextOverflowed(message)) this.#overflowed.add(threadId);
  }

  carries(event: EndedTurn, kept: KeptTurn | undefined, stopped: boolean | undefined): boolean {
    if (event.type !== "turn.completed") return false;
    const overflowed = event.ok === false && !stopped && Boolean(kept?.rerun) && this.#overflow(event);
    const carries = overflowed && this.#used(event.threadId, kept!) < this.#max;
    if (overflowed && !carries) this.#offer(event.threadId, kept!);
    if (!carries) this.#overflowed.delete(event.threadId);
    return carries;
  }

  resume(event: EndedTurn, steps: CarryOnSteps): boolean {
    const overflowed = event.type === "turn.completed" && event.ok === false && this.#overflow(event);
    this.#overflowed.delete(event.threadId);
    if (!overflowed) return false;
    const kept = steps.take();
    const used = kept ? this.#used(event.threadId, kept) : this.#max;
    if (!kept?.rerun || used >= this.#max) return false;
    const key = this.#key(event.threadId, kept);
    this.#tries.delete(key);
    this.#tries.set(key, used + 1);
    while (this.#tries.size > 500) this.#tries.delete(this.#tries.keys().next().value!);
    steps.rewind();
    steps.notice("notice: The chat outgrew the model's context, so later.dog summarized it and carried on with the same job.");
    void kept.rerun(CONTINUE_AFTER_CONTEXT).catch(steps.failed);
    return true;
  }

  startedFresh(threadId: string, requestMessageId: string | undefined): void {
    this.#offered.delete(this.#key(threadId, { requestMessageId }));
  }

  #offer(threadId: string, kept: KeptTurn): void {
    const key = this.#key(threadId, kept);
    if (this.#offered.has(key)) return;
    this.#offered.add(key);
    while (this.#offered.size > 500) this.#offered.delete(this.#offered.keys().next().value!);
    this.#hooks.offer?.(threadId, kept.requestMessageId);
  }

  #overflow(event: EndedTurn): boolean {
    return this.#overflowed.has(event.threadId) || contextOverflowed(event.stopReason);
  }

  #key(threadId: string, kept: KeptTurn): string {
    return `${threadId}:${kept.requestMessageId ?? ""}`;
  }

  #used(threadId: string, kept: KeptTurn): number {
    return this.#tries.get(this.#key(threadId, kept)) ?? 0;
  }
}
