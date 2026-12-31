import { asksForDetails, isSharedHost, normalizeSecureHost, type SecureFieldDetail, type SecureFormField } from "./secure-form.ts";

export const VAULT_MAX_LOGINS = 500;
export const VAULT_VALUE_CHARS = 512;
export const VAULT_NOTE_CHARS = 500;
export const VAULT_IMPORT_BYTES = 2_000_000;
export const VAULT_ALLOW_PREFIX = "vault:";
export const VAULT_DETAIL_CHARS = 200;
export const VAULT_DETAIL_KEYS = [
  "name", "email", "tel", "organization", "address-line1", "address-line2", "address-level2", "address-level1", "postal-code", "country-name",
] as const;
export type VaultDetailKey = (typeof VAULT_DETAIL_KEYS)[number];
export type VaultDetails = Partial<Record<VaultDetailKey, string>>;

export interface VaultDetailsView {
  available: boolean;
  details: VaultDetails;
}

export interface VaultLogin {
  id: string;
  site: string;
  username: string;
  note?: string;
  kind?: "secret";
  createdBy?: string;
  updatedAt: number;
  usedAt?: number;
  workedAt?: number;
}

export type VaultUnavailable = "cloud-only" | "unreadable";

export interface VaultView {
  available: boolean;
  reason?: VaultUnavailable;
  logins: VaultLogin[];
}

export interface VaultOffers {
  available: boolean;
  logins: VaultLogin[];
  lookalike: string | null;
}

export interface VaultImportResult {
  added: number;
  updated: number;
  skipped: number;
  full: number;
}

export interface VaultFieldPlan {
  username?: string;
  password?: string;
}

export function vaultSite(raw: unknown): string | null {
  const host = normalizeSecureHost(raw);
  if (!host) return null;
  const labels = host.split(".");
  if (/^\d+$/.test(labels[labels.length - 1]!)) return null;
  const tail = labels.slice(-2).join(".");
  if (!isSharedHost(tail)) return tail;
  return labels.length > 2 ? labels.slice(-3).join(".") : null;
}

export function vaultAccount(site: string, username: string): string {
  return `${site}\n${username.toLowerCase()}`;
}

export function newestFirst(a: Pick<VaultLogin, "updatedAt" | "workedAt">, b: Pick<VaultLogin, "updatedAt" | "workedAt">): number {
  return (b.workedAt ?? 0) - (a.workedAt ?? 0) || b.updatedAt - a.updatedAt;
}

export function oneRowPerAccount<T extends Pick<VaultLogin, "site" | "username" | "updatedAt" | "workedAt">>(logins: readonly T[]): T[] {
  const best = new Map<string, T>();
  for (const login of logins) {
    const account = vaultAccount(login.site, login.username);
    const kept = best.get(account);
    if (!kept || newestFirst(login, kept) < 0) best.set(account, login);
  }
  return logins.filter((login) => best.get(vaultAccount(login.site, login.username)) === login);
}

export function vaultAllowKey(site: string): string {
  return VAULT_ALLOW_PREFIX + site;
}

export function vaultAllowSite(key: string): string | null {
  return key.startsWith(VAULT_ALLOW_PREFIX) ? vaultSite(key.slice(VAULT_ALLOW_PREFIX.length)) : null;
}

export function detailValue(details: VaultDetails, wanted: SecureFieldDetail): string {
  const name = details.name?.trim() ?? "";
  const words = name.split(/\s+/).filter(Boolean);
  switch (wanted) {
    case "given-name": return words.length > 1 ? words.slice(0, -1).join(" ") : name;
    case "family-name": return words.length > 1 ? words[words.length - 1]! : "";
    case "street-address": return [details["address-line1"], details["address-line2"]].map((line) => line?.trim() ?? "").filter(Boolean).join(", ");
    default: return details[wanted]?.trim() ?? "";
  }
}

export function detailsFill(fields: readonly Pick<SecureFormField, "id" | "autocomplete">[], details: VaultDetails): Record<string, string> {
  return Object.fromEntries(fields.flatMap((field) => {
    const value = field.autocomplete ? detailValue(details, field.autocomplete) : "";
    return value ? [[field.id, value]] : [];
  }));
}

export function detailsFromForm(fields: readonly Pick<SecureFormField, "id" | "autocomplete">[], values: ReadonlyMap<string, string>): VaultDetails {
  const keys: readonly string[] = VAULT_DETAIL_KEYS;
  return Object.fromEntries(fields.flatMap((field) => {
    const value = values.get(field.id)?.trim();
    return field.autocomplete && keys.includes(field.autocomplete) && value ? [[field.autocomplete, value]] : [];
  }));
}

const MASKED_ACCOUNT = /[*＊∗✱﹡⁎★☆×•●○◌◎◦◯〇∙⋅·‧・⬤⚫⚪…⋯‥■□▪▫█▓▒░]|#{2,}|\?{2,}|\.{3}|\.{2,}@|x{3,}|(?:^|[\s(-])x{2,}(?:[\s)-]|$)|^x{2,}\d{2,}$|@$|[[(](?:hidden|masked|redacted)[\])]|^(?:hidden|masked|redacted)$/iu;

export function fullAccount(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const account = raw.trim();
  return account && !MASKED_ACCOUNT.test(account) ? account : null;
}

type LoginField = Pick<SecureFormField, "id" | "type" | "autocomplete"> & Partial<Pick<SecureFormField, "label">>;

const PASSWORD_CORE = new Set(["password", "pass", "passwd", "pwd", "pw", "passphrase"]);
const PASSWORD_MODIFIERS = new Set(["login", "signin", "account", "user", "your", "my", "current", "enter", "type", "site", "main", "primary", "member", "the", "required"]);
const USERNAME_CORE = new Set(["username", "user", "userid", "email", "mail", "phone", "mobile", "telephone", "tel", "login", "signin", "handle", "account", "identifier"]);
const USERNAME_MODIFIERS = new Set(["address", "number", "id", "name", "or", "and", "your", "my", "enter", "type", "work", "personal", "business", "member", "cell", "the", "required", "primary", "main", "site"]);
const NON_LOGIN_EMAIL = new Set(["recovery", "backup", "alternate", "secondary", "billing", "shipping", "support", "contact", "invite", "recipient"]);

function fieldTokens(text: string): string[] {
  return text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replaceAll("_", " ")
    .toLowerCase()
    .replace(/\bsign[\s-]+in\b/g, "signin")
    .replace(/\blog[\s-]+in\b/g, "login")
    .replace(/\be[\s-]+mail\b/g, "email")
    .replace(/\buser[\s-]+name\b/g, "username")
    .replace(/\buser[\s-]+id\b/g, "userid")
    .match(/[\p{L}\p{N}]+/gu) ?? [];
}

function matchesPositive(text: string, core: ReadonlySet<string>, modifiers: ReadonlySet<string>): boolean {
  const tokens = fieldTokens(text);
  return tokens.some((token) => core.has(token)) && tokens.every((token) => core.has(token) || modifiers.has(token));
}

function isLoginPasswordField(field: LoginField): boolean {
  if (field.type !== "password") return false;
  if (!matchesPositive(field.id, PASSWORD_CORE, PASSWORD_MODIFIERS)) return false;
  return field.label === undefined || matchesPositive(field.label, PASSWORD_CORE, PASSWORD_MODIFIERS);
}

function isLoginUsernameField(field: LoginField): boolean {
  if (field.type === "email" || (field.type === "text" && field.autocomplete === "email")) {
    const tokens = [...fieldTokens(field.id), ...(field.label ? fieldTokens(field.label) : [])];
    return !tokens.some((token) => NON_LOGIN_EMAIL.has(token));
  }
  if (field.type !== "text") return false;
  if (!matchesPositive(field.id, USERNAME_CORE, USERNAME_MODIFIERS)) return false;
  return field.label === undefined || matchesPositive(field.label, USERNAME_CORE, USERNAME_MODIFIERS);
}

export function vaultFieldPlan(fields: readonly LoginField[]): VaultFieldPlan | null {
  if (asksForDetails(fields)) return null;
  const plan: VaultFieldPlan = {};
  for (const field of fields) {
    if (isLoginPasswordField(field)) {
      if (plan.password) return null;
      plan.password = field.id;
    } else if (isLoginUsernameField(field)) {
      if (plan.username) return null;
      plan.username = field.id;
    } else {
      return null;
    }
  }
  return plan.username || plan.password ? plan : null;
}

export function savesAsLogin(fields: readonly LoginField[], account?: string): boolean {
  const plan = vaultFieldPlan(fields);
  return Boolean(plan?.password && (plan.username || fullAccount(account)));
}
