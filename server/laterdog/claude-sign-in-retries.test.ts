import { describe, expect, it, vi } from "vitest";

import { errorClass } from "./account-journal.ts";
import { claudeSignInWords, noteSignInRetry, sameSignInAgain, signInReady, signInRetriesSpent, SIGN_IN_WAITS_MS, waitForSignIn } from "./claude-sign-in-retries.ts";

const NOW = 1_000_000_000;

describe("how often one turn retries a refused sign-in", () => {
  it("allows the first retry, a later one after a renewal, and no more than three in an hour", () => {
    expect(signInRetriesSpent(undefined, "token-revoked", 1, NOW)).toBe(false);
    let used = noteSignInRetry(undefined, 1, NOW);
    expect(signInRetriesSpent(used, "token-revoked", 2, NOW)).toBe(false);
    used = noteSignInRetry(noteSignInRetry(used, 2, NOW), 3, NOW);
    expect(signInRetriesSpent(used, "token-revoked", 4, NOW)).toBe(true);
    expect(signInRetriesSpent(used, "token-revoked", 4, NOW + 61 * 60_000)).toBe(false);
  });

  it("does not retry again where there is no saved sign-in to compare, or a refresh lock on the same one", () => {
    const used = noteSignInRetry(undefined, 1, NOW);
    expect(signInRetriesSpent(used, "token-revoked", null, NOW)).toBe(true);
    expect(signInRetriesSpent(used, "refresh-lock-busy", 1, NOW)).toBe(true);
    expect(signInRetriesSpent(used, "refresh-lock-busy", 2, NOW)).toBe(false);
    expect(sameSignInAgain(used, 1)).toBe(true);
    expect(sameSignInAgain(undefined, null)).toBe(false);
  });

  it("is ready on a renewed or long-lived sign-in, not on the refused one that is nearly over", () => {
    const facts = { cause: "token-revoked" as const, before: undefined, refused: NOW + 180_000, stamp: NOW + 180_000, signedInAtHome: true, now: NOW };
    expect(signInReady(facts)).toBe(false);
    expect(signInReady({ ...facts, stamp: NOW + 8 * 3_600_000 })).toBe(true);
    expect(signInReady({ ...facts, refused: NOW + 3_600_000, stamp: NOW + 3_600_000 })).toBe(true);
    expect(signInReady({ ...facts, stamp: NOW + 8 * 3_600_000, signedInAtHome: false })).toBe(false);
    expect(signInReady({ ...facts, stamp: NOW + 8 * 3_600_000, before: noteSignInRetry(undefined, NOW + 8 * 3_600_000, NOW) })).toBe(false);
    expect(signInReady({ ...facts, cause: "refresh-lock-busy", signedInAtHome: false })).toBe(true);
  });

  it("waits for the renewed sign-in, gives up after the last wait, and stops when the person does", async () => {
    let looks = 0;
    const renew = vi.fn(async () => undefined);
    await expect(waitForSignIn({ ready: () => ++looks > 3, renew, signal: new AbortController().signal, delayScale: 0.001 })).resolves.toBe(true);
    const never = vi.fn(async () => { throw new Error("offline"); });
    await expect(waitForSignIn({ ready: () => false, renew: never, signal: new AbortController().signal, delayScale: 0.001 })).resolves.toBe(false);
    expect(never).toHaveBeenCalledTimes(SIGN_IN_WAITS_MS.length);
    const stopped = new AbortController();
    stopped.abort();
    await expect(waitForSignIn({ ready: () => true, renew, signal: stopped.signal, delayScale: 0.001 })).resolves.toBe(false);
    const hung = new AbortController();
    const waiting = waitForSignIn({ ready: () => false, renew: () => new Promise<never>(() => {}), signal: hung.signal, delayScale: 0.001 });
    hung.abort();
    await expect(waiting).resolves.toBe(false);
  });

  it("puts a revoked sign-in in plain words and keeps every other refusal's own", () => {
    expect(claudeSignInWords("token-revoked", "OAuth token revoked", "Work")).toBe("Work needs signing in again. Sign in to Claude to carry on.");
    expect(claudeSignInWords("sign-in-missing", "Not logged in", "Work")).toBe("Not logged in");
    expect(claudeSignInWords("token-revoked", "API Error: 401 API key has been revoked", "Work")).toBe("API Error: 401 API key has been revoked");
    expect(errorClass("Work needs signing in again. Sign in to Claude to carry on.", "token-revoked")).toBe("auth");
  });
});
