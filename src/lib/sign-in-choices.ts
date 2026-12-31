import { asksForDetails, type SecureFormCardData, type SecureFormField } from "../../shared/secure-form";
import { vaultAccount, vaultFieldPlan, type VaultLogin } from "../../shared/vault";

export type SignInPhase = "pick" | "type";

export function firstPhase(card: Pick<SecureFormCardData, "tried">, logins: readonly VaultLogin[]): SignInPhase {
  return card.tried?.rejected || logins.length === 0 ? "type" : "pick";
}

export function keptValues(card: Pick<SecureFormCardData, "fields" | "tried">): Record<string, string> {
  const username = card.tried?.username;
  const plan = vaultFieldPlan(card.fields);
  return username && plan?.username ? { [plan.username]: username } : {};
}

function accountConfirmedByPerson(card: Pick<SecureFormCardData, "account" | "tried">): boolean {
  return Boolean(card.account && card.tried?.usernameFromPerson && card.tried.username?.toLowerCase() === card.account.toLowerCase());
}

export function saveAtFirst(card: Pick<SecureFormCardData, "fields" | "tried" | "account" | "saveChoice">): boolean {
  if (asksForDetails(card.fields)) return false;
  if (card.tried?.save !== undefined) return card.tried.save;
  if (card.saveChoice !== undefined) return card.saveChoice;
  if (card.account) {
    if (!accountConfirmedByPerson(card)) return false;
    return card.tried?.login !== undefined || !card.tried?.rejected;
  }
  if (card.tried?.login !== undefined) return true;
  if (!card.tried) return true;
  return Boolean(card.tried.usernameFromPerson && !card.tried.rejected);
}

export function savesOverAccount(card: Pick<SecureFormCardData, "fields" | "account">, logins: readonly VaultLogin[], values: Readonly<Record<string, string>>): boolean {
  const plan = vaultFieldPlan(card.fields);
  const typed = plan?.username ? (values[plan.username] ?? "").trim() : card.account?.trim() ?? "";
  return typed !== "" && logins.some((login) => vaultAccount(login.site, login.username) === vaultAccount(login.site, typed));
}

export function asksForPassword(fields: readonly Pick<SecureFormField, "type" | "autocomplete">[]): boolean {
  return !asksForDetails(fields) && fields.some((field) => field.type === "password");
}

export function firstEmpty(fields: readonly Pick<SecureFormField, "id" | "type" | "optional">[], values: Readonly<Record<string, string>>): number {
  const index = fields.findIndex((field) => !field.optional && !(field.type === "password" ? values[field.id] ?? "" : (values[field.id] ?? "").trim()));
  return index < 0 ? 0 : index;
}

export function monogram(username: string): string {
  const first = [...username.trim()][0] ?? "";
  return /\p{L}|\p{N}/u.test(first) ? first.toUpperCase() : "•";
}
