import { interruptibleDelay } from "../drivers/retry.ts";
import type { SignInCause } from "./account-journal.ts";
import { CLAUDE_REFRESH_MARGIN_MS, claudeSignInAgainMessage } from "./claude-refresh-lock.ts";

export const SIGN_IN_RETRIES_PER_HOUR = 3;
export const SIGN_IN_WAITS_MS: readonly number[] = [0, 5_000, 10_000, 20_000];

const HOUR_MS = 60 * 60_000;

export interface SignInRetries {
  stamp: number | null;
  at: readonly number[];
}

const lately = (before: SignInRetries | undefined, now: number) => (before?.at ?? []).filter((at) => now - at < HOUR_MS);

export function sameSignInAgain(before: SignInRetries | undefined, stamp: number | null): boolean {
  return before !== undefined && (stamp === null || stamp === before.stamp);
}

export function signInRetriesSpent(before: SignInRetries | undefined, cause: SignInCause, stamp: number | null, now: number): boolean {
  if (!before) return false;
  if (stamp === null || lately(before, now).length >= SIGN_IN_RETRIES_PER_HOUR) return true;
  return cause === "refresh-lock-busy" && sameSignInAgain(before, stamp);
}

export function noteSignInRetry(before: SignInRetries | undefined, stamp: number | null, now: number): SignInRetries {
  return { stamp, at: [...lately(before, now), now] };
}

export function signInReady(facts: {
  cause: SignInCause;
  before: SignInRetries | undefined;
  refused: number | null;
  stamp: number | null;
  signedInAtHome: boolean;
  now: number;
}): boolean {
  if (facts.cause === "refresh-lock-busy") return true;
  if (!facts.signedInAtHome || sameSignInAgain(facts.before, facts.stamp)) return false;
  return facts.stamp === null || facts.stamp !== facts.refused || facts.stamp - facts.now > CLAUDE_REFRESH_MARGIN_MS;
}

export async function waitForSignIn(options: {
  ready: () => boolean;
  renew: () => Promise<unknown>;
  signal: AbortSignal;
  delayScale: number;
}): Promise<boolean> {
  const stopped = new Promise<void>((done) => options.signal.addEventListener("abort", () => done(), { once: true }));
  for (const wait of SIGN_IN_WAITS_MS) {
    if (wait) await interruptibleDelay(wait * options.delayScale, options.signal).promise;
    if (options.signal.aborted) return false;
    if (options.ready()) return true;
    try { await Promise.race([options.renew(), stopped]); } catch {}
    if (options.signal.aborted) return false;
    if (options.ready()) return true;
  }
  return false;
}

export function claudeSignInWords(cause: SignInCause, raw: string, account: string | undefined): string {
  return cause === "token-revoked" && /\boauth\b/i.test(raw) ? `${claudeSignInAgainMessage(account)} Sign in to Claude to carry on.` : raw;
}
