import { classifyError } from "../drivers/retry.ts";
import { claudeRefreshLockWords } from "./claude-refresh-lock.ts";
import { noteDiagnostic, type DiagnosticFields } from "./diagnostics-journal.ts";

export const ACCOUNT_CAUSES = ["usage-limit", "refresh-lock-busy", "token-revoked", "sign-in-rejected", "sign-in-missing", "sign-in-checks-failed"] as const;
export type AccountCause = typeof ACCOUNT_CAUSES[number];
export type SignInCause = Exclude<AccountCause, "usage-limit">;

export type AccountJournalKind =
  | "benched"
  | "recovered"
  | "switched"
  | "signed-in-again"
  | "needs-setup"
  | "sign-in-checked"
  | "retried-same";

export interface AccountAbout {
  threadId?: string;
  botId?: string;
}

export interface BenchWhy extends AccountAbout {
  cause?: AccountCause;
  errorClass?: string;
}

const REVOKED = /\brevoked\b/i;
const MISSING = /\bnot logged in\b|\blogged out\b|\bno (?:saved )?sign-in\b|\bmissing bearer\b/i;
const CAUSE_NAMES: ReadonlySet<string> = new Set(ACCOUNT_CAUSES);

export function signInCause(text: string): SignInCause {
  if (claudeRefreshLockWords(text)) return "refresh-lock-busy";
  if (REVOKED.test(text)) return "token-revoked";
  if (MISSING.test(text)) return "sign-in-missing";
  return "sign-in-rejected";
}

export function accountCause(value: unknown): AccountCause | undefined {
  return typeof value === "string" && CAUSE_NAMES.has(value) ? value as AccountCause : undefined;
}

export function errorClass(text: string | undefined, cause?: AccountCause): string {
  if (cause === "token-revoked") return "auth";
  if (!text?.trim()) return "none";
  if (claudeRefreshLockWords(text)) return "refresh_lock";
  return classifyError({ text }).reason.slice(0, 40);
}

export function noteAccount(kind: AccountJournalKind, account: string, fields: DiagnosticFields = {}, about: AccountAbout = {}): void {
  noteDiagnostic(`account.${kind}`, {
    ...(about.threadId ? { threadId: about.threadId } : {}),
    ...(about.botId ? { botId: about.botId } : {}),
    fields: { account, ...fields },
  });
}
