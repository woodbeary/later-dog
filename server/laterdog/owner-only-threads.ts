import type { Message } from "../store.ts";

export interface OwnerOnlyThreadsDeps {
  lastMessage(threadId: string): Message | undefined;
  wholeThread(threadId: string): readonly Message[];
  decide(threadId: string, thread: readonly Message[]): boolean;
  answer?(threadId: string, whole: () => boolean): boolean;
}

const KEPT = 5_000;

export function lastMessageKey(last: Message | undefined): string {
  return last ? `${last.id}:${last.card?.answeredBy ? JSON.stringify(last.card.answeredBy) : ""}` : "";
}

export class OwnerOnlyThreads {
  private readonly known = new Map<string, { last: string; owner: boolean }>();

  private readonly deps: OwnerOnlyThreadsDeps;

  constructor(deps: OwnerOnlyThreadsDeps) {
    this.deps = deps;
  }

  ownerOnly(threadId: string): boolean {
    const last = lastMessageKey(this.deps.lastMessage(threadId));
    const cached = this.known.get(threadId);
    if (cached && cached.last === last) return cached.owner;
    const whole = () => this.deps.decide(threadId, this.deps.wholeThread(threadId));
    const owner = this.deps.answer ? this.deps.answer(threadId, whole) : whole();
    if (this.known.size > KEPT) this.known.clear();
    this.known.set(threadId, { last, owner });
    return owner;
  }

  clear(): void {
    this.known.clear();
  }
}
