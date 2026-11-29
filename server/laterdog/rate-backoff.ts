import { classifyError } from "../drivers/retry.ts";

export const RATE_BACKOFF_MS: readonly number[] = [20_000, 60_000, 180_000];
export const RATE_BACKOFF_FORGET_MS = 30 * 60_000;

export type Busy = "rate_limited" | "overloaded";

export function busyReason(text: string): Busy | undefined {
  const { reason } = classifyError({ text });
  return reason === "rate_limited" || reason === "overloaded" ? reason : undefined;
}

export function backoffNotice(busy: Busy, delayMs: number): string {
  const wait = delayMs < 60_000 ? `${Math.round(delayMs / 1000)} s` : `${Math.round(delayMs / 60_000)} min`;
  return busy === "rate_limited"
    ? `The account is sending too fast for the moment (a short rate limit, not its usage limit). Trying again in ${wait}.`
    : `The model is busy for the moment. Trying again in ${wait}.`;
}

export interface Backoff {
  busy: Busy;
  delayMs: number;
}

export class RateBackoff {
  private readonly seen = new Map<string, Busy>();
  private readonly tries = new Map<string, { count: number; at: number }>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  note(threadId: string, text: string): void {
    const busy = busyReason(text);
    if (busy) this.seen.set(threadId, busy);
  }

  ended(threadId: string, ok: boolean): Backoff | undefined {
    const busy = this.seen.get(threadId);
    this.seen.delete(threadId);
    if (ok) {
      this.tries.delete(threadId);
      return undefined;
    }
    if (!busy) return undefined;
    const now = this.now();
    const last = this.tries.get(threadId);
    const count = last && now - last.at < RATE_BACKOFF_FORGET_MS ? last.count : 0;
    const delayMs = RATE_BACKOFF_MS[count];
    if (delayMs === undefined) return undefined;
    this.tries.set(threadId, { count: count + 1, at: now });
    return { busy, delayMs };
  }

  forget(threadId: string): void {
    this.seen.delete(threadId);
  }
}
