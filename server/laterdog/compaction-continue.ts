export const CARRY_ON_AFTER_COMPACTION =
  "later.dog: this chat was just summarized to make room, and the job is not over. Carry on with it in this same turn from where you were, " +
  "without redoing finished work. Never stop, report partly done or move the work to a fresh chat because the chat is long: it is summarized again whenever it fills.";

export const CONTINUE_AFTER_CONTEXT =
  "[later.dog note, not typed by the person: your last turn stopped because this chat outgrew the model's context. " +
  "The chat now starts fresh from a summary of the earlier conversation. Anything that turn already did (files written, commands run) is still in place. " +
  "First check the current state, then carry on with the same job from where it stopped without redoing finished work. There is no need to mention it.]";

export const CONTEXT_CARRY_TRIES = 2;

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

export class ContextCarryOn {
  readonly #tries = new Map<string, number>();
  readonly #overflowed = new Set<string>();
  readonly #max: number;

  constructor(max = CONTEXT_CARRY_TRIES) {
    this.#max = max;
  }

  note(threadId: string, message: string | null | undefined): void {
    if (contextOverflowed(message)) this.#overflowed.add(threadId);
  }

  carries(event: EndedTurn, kept: KeptTurn | undefined, stopped: boolean | undefined): boolean {
    if (event.type !== "turn.completed") return false;
    const carries = event.ok === false && !stopped && Boolean(kept?.rerun) && this.#overflow(event) && this.#used(event.threadId, kept!) < this.#max;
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
