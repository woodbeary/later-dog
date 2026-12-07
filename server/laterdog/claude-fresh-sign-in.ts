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

export function claudeSignedInAtHome(instanceId: string, env: NodeJS.ProcessEnv, reads: HomeSignInReads = {}): boolean {
  if ((reads.platform ?? process.platform) !== "linux") return false;
  let file: string | null;
  try {
    file = claudeAccountFile({ command: "", env: plainEnvironment(env) });
  } catch {
    return false;
  }
  if (!file) return false;
  const saved = (reads.read ?? readSavedClaudeSignIn)(file);
  if (saved.kind !== "token") return false;
  if ((reads.signedOut ?? claudeSignInRefresh.signedOut)(instanceId)) return false;
  return saved.expiresAt - (reads.now ?? Date.now)() > CLAUDE_LEND_MIN_LEFT_MS;
}

export interface SameAccountRetryFacts {
  cause: FreshSignInCause;
  alreadyRetried: boolean;
  signedInAtHome: () => boolean;
}

export function retriesOnSameAccount(facts: SameAccountRetryFacts): boolean {
  if (facts.alreadyRetried) return false;
  return facts.cause === "refresh-lock-busy" || facts.signedInAtHome();
}

export function freshSignInRetryText(text: string, startedWork: boolean): string {
  return startedWork ? CONTINUE_AFTER_RESET : text;
}
