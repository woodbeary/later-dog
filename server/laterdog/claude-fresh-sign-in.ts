import { CONTINUE_AFTER_RESET } from "./account-battery.ts";
import type { SignInCause } from "./account-journal.ts";
import { CLAUDE_LEND_MIN_LEFT_MS, claudeAccountFile, claudeSignInRefresh, plainEnvironment, readSavedClaudeSignIn, type SavedClaudeSignIn } from "./claude-sign-in-refresh.ts";

export type FreshSignInCause = SignInCause;

export interface HomeSignInReads {
  platform?: NodeJS.Platform;
  read?: (file: string) => SavedClaudeSignIn;
  signedOut?: (instanceId: string) => boolean;
  now?: () => number;
}

export function claudeHomeSignInStamp(instanceId: string, env: NodeJS.ProcessEnv, reads: HomeSignInReads = {}): number | null {
  if ((reads.platform ?? process.platform) !== "linux") return null;
  let file: string | null;
  try {
    file = claudeAccountFile({ command: "", env: plainEnvironment(env) });
  } catch {
    return null;
  }
  if (!file) return null;
  const saved = (reads.read ?? readSavedClaudeSignIn)(file);
  if (saved.kind !== "token") return null;
  if ((reads.signedOut ?? claudeSignInRefresh.signedOut)(instanceId)) return null;
  return saved.expiresAt;
}

export function claudeSignedInAtHome(instanceId: string, env: NodeJS.ProcessEnv, reads: HomeSignInReads = {}): boolean {
  const stamp = claudeHomeSignInStamp(instanceId, env, reads);
  return stamp !== null && stamp - (reads.now ?? Date.now)() > CLAUDE_LEND_MIN_LEFT_MS;
}

export interface SameAccountRetryFacts {
  cause: FreshSignInCause;
  spent: boolean;
  signedInAtHome: () => boolean;
  heldAtHome?: () => boolean;
}

export function retriesOnSameAccount(facts: SameAccountRetryFacts): boolean {
  if (facts.spent) return false;
  return facts.cause === "refresh-lock-busy" || facts.signedInAtHome() || Boolean(facts.heldAtHome?.());
}

export function freshSignInRetryText(text: string, startedWork: boolean): string {
  return startedWork ? CONTINUE_AFTER_RESET : text;
}
