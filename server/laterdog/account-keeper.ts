import { existsSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { writeFileAtomic } from "../atomic.ts";
import type { InstanceConfigMap } from "../contracts.ts";
import { codexAccountEmail, codexHome } from "../drivers/codex-identity.ts";
import { grokHome } from "../drivers/acp/grok.ts";
import { splitCliString } from "../env-path.ts";
import { PASS, type RouteHandler } from "../routes/table.ts";
import type { RequestAuth } from "../request-auth.ts";
import { claudeCredentialsFile } from "./claude-keychain.ts";
import { readSavedClaudeSignIn } from "./claude-sign-in-refresh.ts";
import { currentGrokLogin } from "./guest-grok-login.ts";
import { noteAccount } from "./account-journal.ts";

export type KeptKind = "claude" | "codex" | "grok";
export type SignInState = "fresh" | "renewed" | "failing" | "signed-out" | "missing";

export interface SavedSignIn { expiresAt: number | null; refreshable: boolean; renewedAt?: number | null }

export interface KeptAccount {
  instanceId: string;
  kind: KeptKind;
  handedOver: boolean;
  read(): SavedSignIn | null;
  renew?(earlyBy: number): Promise<void>;
  renewsEarly?: boolean;
}

export interface SignInStatus {
  instanceId: string;
  kind: KeptKind;
  state: SignInState;
  expiresAt: number | null;
  checkedAt: number;
  renewedAt: number | null;
  failures: number;
  handedOver: boolean;
  setAside: boolean;
  reason?: string;
}

export const KEEPER_EVERY_MS = 10 * 60_000;
export const KEEPER_FIRST_AFTER_MS = 90_000;
export const KEEPER_RENEW_WHEN_LEFT_MS = 2 * 60 * 60_000;
export const KEEPER_RENEW_AFTER_AGE_MS = 7 * 24 * 60 * 60_000;
export const KEEPER_RETRY_MIN_MS = 10 * 60_000;
export const KEEPER_RETRY_MAX_MS = 6 * 60 * 60_000;
export const KEEPER_RETRY_SHARE = 6;
const FILE_LIMIT = 1024 * 1024;

const REASON: Record<SignInState, string | undefined> = {
  fresh: undefined,
  renewed: undefined,
  missing: "No sign-in is saved for this account on My Cloud.",
  failing: "Renewing this sign-in failed. later.dog tries again soon, and less often the longer it stays out.",
  "signed-out": "This sign-in expired and could not be renewed. Sign in to this account again.",
};
const HANDED_OVER = "This sign-in came from a Mac. If that Mac still uses the same account, each side renewing it can sign the other out; sign in here directly instead.";

const flights = new Map<string, Promise<unknown>>();
export function oneAtATime<T>(key: string, work: () => Promise<T>): Promise<T> {
  const running = flights.get(key) as Promise<T> | undefined;
  if (running) return running;
  const started = work().finally(() => { if (flights.get(key) === started) flights.delete(key); });
  flights.set(key, started);
  return started;
}

function readJson(file: string): Record<string, unknown> | null {
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > FILE_LIMIT) return null;
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

const record = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const ms = (value: unknown): number | null => {
  const at = typeof value === "number" ? (value < 1e12 ? value * 1000 : value) : typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(at) && at > 0 ? at : null;
};

export function jwtExpiry(token: unknown): number | null {
  if (typeof token !== "string") return null;
  const payload = token.split(".")[1];
  if (!payload) return null;
  try { return ms(record(JSON.parse(Buffer.from(payload, "base64url").toString("utf8"))).exp); } catch { return null; }
}

export function readCodexSignIn(home: string): SavedSignIn | null {
  const auth = readJson(join(home, "auth.json"));
  if (!auth || (auth.auth_mode !== undefined && auth.auth_mode !== "chatgpt")) return null;
  const tokens = record(auth.tokens);
  if (typeof tokens.access_token !== "string" || !tokens.access_token) return null;
  return { expiresAt: jwtExpiry(tokens.access_token), refreshable: typeof tokens.refresh_token === "string" && tokens.refresh_token.length > 0, renewedAt: ms(auth.last_refresh) };
}

export function readGrokSignIn(file: string): SavedSignIn | null {
  const auth = readJson(file);
  if (!auth) return null;
  const entries = Object.values(auth).map(record).filter(entry => typeof entry.key === "string" && entry.key);
  if (entries.length !== 1) return null;
  const entry = entries[0]!;
  return { expiresAt: ms(entry.expires_at), refreshable: typeof entry.refresh_token === "string" && entry.refresh_token.length > 0 };
}

export function renewCodex(cli: string, env: Record<string, string | undefined>): Promise<boolean> {
  const home = codexHome(env);
  if (!home) return Promise.resolve(false);
  return oneAtATime(`codex:${home}`, async () => Boolean(await codexAccountEmail(cli, env, 30_000, true)));
}

export interface FailedRenewal { expiresAt: number | null; failedSince: number; triedAt: number; failures: number }

export function retryEvery(outFor: number): number {
  return Math.min(KEEPER_RETRY_MAX_MS, Math.max(KEEPER_RETRY_MIN_MS, outFor / KEEPER_RETRY_SHARE));
}

const instant = (value: unknown): number | null => typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;

function readFailedRenewals(file: string | undefined): Map<string, FailedRenewal> {
  const out = new Map<string, FailedRenewal>();
  for (const [instanceId, value] of Object.entries(file ? readJson(file) ?? {} : {})) {
    const entry = record(value);
    const failedSince = instant(entry.failedSince);
    const triedAt = instant(entry.triedAt);
    if (failedSince === null || triedAt === null) continue;
    out.set(instanceId, { expiresAt: instant(entry.expiresAt), failedSince, triedAt, failures: typeof entry.failures === "number" && entry.failures > 0 ? Math.floor(entry.failures) : 1 });
  }
  return out;
}

export function due(saved: SavedSignIn, now: number, leftMs = KEEPER_RENEW_WHEN_LEFT_MS, ageMs = KEEPER_RENEW_AFTER_AGE_MS): boolean {
  if (saved.expiresAt !== null && saved.expiresAt - now <= leftMs) return true;
  return saved.renewedAt !== undefined && saved.renewedAt !== null && now - saved.renewedAt >= ageMs;
}

export interface AccountKeeperOptions {
  accounts(): KeptAccount[];
  now?: () => number;
  everyMs?: number;
  firstAfterMs?: number;
  leftMs?: number;
  ageMs?: number;
  renewing?: () => boolean;
  failuresFile?: string;
}

export interface AccountKeeper {
  start(): () => void;
  check(): Promise<void>;
  renew(instanceId: string): Promise<SignInStatus | null>;
  status(): SignInStatus[];
  signedOut(instanceId: string): boolean;
  onChange(listener: (instanceId: string) => void): void;
}

export function createAccountKeeper(options: AccountKeeperOptions): AccountKeeper {
  const now = options.now ?? Date.now;
  const everyMs = options.everyMs ?? KEEPER_EVERY_MS;
  const firstAfterMs = options.firstAfterMs ?? KEEPER_FIRST_AFTER_MS;
  const leftMs = options.leftMs ?? KEEPER_RENEW_WHEN_LEFT_MS;
  const ageMs = options.ageMs ?? KEEPER_RENEW_AFTER_AGE_MS;
  const renewing = options.renewing ?? (() => true);
  const statuses = new Map<string, SignInStatus>();
  const failed = readFailedRenewals(options.failuresFile);
  const keepFailures = () => {
    if (!options.failuresFile) return;
    try { writeFileAtomic(options.failuresFile, JSON.stringify(Object.fromEntries(failed)), { mode: 0o600, durable: false }); } catch {}
  };
  const failureOf = (instanceId: string, saved: SavedSignIn | null): FailedRenewal | undefined => {
    const entry = failed.get(instanceId);
    if (!entry || !saved || entry.expiresAt === (saved.expiresAt ?? null)) return entry;
    failed.delete(instanceId);
    keepFailures();
    return undefined;
  };
  const listeners = new Set<(instanceId: string) => void>();
  let checking: Promise<void> | null = null;

  const publish = (next: SignInStatus, ran = false) => {
    const before = statuses.get(next.instanceId);
    const changed = before?.state !== next.state || before.setAside !== next.setAside;
    const lastTry = failed.get(next.instanceId);
    const setAsideBeforeThisStart = before === undefined && !ran && lastTry !== undefined && lastTry.expiresAt !== null && lastTry.expiresAt <= lastTry.triedAt;
    if (changed && next.setAside && !setAsideBeforeThisStart) noteAccount("benched", next.instanceId, { cause: "sign-in-checks-failed", failures: next.failures, restMinutes: null, errorClass: null });
    if (ran || changed) {
      noteAccount("sign-in-checked", next.instanceId, {
        by: "account-keeper", engine: next.kind, ok: next.state === "fresh" || next.state === "renewed", found: next.state, ran, failures: next.failures, setAside: next.setAside,
        expiresInMinutes: next.expiresAt === null ? null : Math.round((next.expiresAt - next.checkedAt) / 60_000),
      });
    }
    statuses.set(next.instanceId, next);
    if (changed) for (const listener of listeners) listener(next.instanceId);
    return next;
  };

  const judge = (account: KeptAccount, saved: SavedSignIn | null, renewedAt: number | null): SignInStatus => {
    const at = now();
    const failure = failureOf(account.instanceId, saved);
    const expired = saved?.expiresAt !== undefined && saved.expiresAt !== null && saved.expiresAt <= at;
    const state: SignInState = !saved ? "missing"
      : expired ? (!account.renew || !saved.refreshable || failure ? "signed-out" : "failing")
      : failure ? "failing" : renewedAt !== null ? "renewed" : "fresh";
    const reason = [REASON[state], state !== "fresh" && state !== "renewed" && account.handedOver ? HANDED_OVER : undefined].filter(Boolean).join(" ") || undefined;
    return { instanceId: account.instanceId, kind: account.kind, state, expiresAt: saved?.expiresAt ?? null, checkedAt: at, renewedAt, failures: failure?.failures ?? 0, handedOver: account.handedOver, setAside: state === "signed-out" && failure !== undefined, ...(reason ? { reason } : {}) };
  };

  const expiredAt = (saved: SavedSignIn | null) => saved?.expiresAt !== undefined && saved.expiresAt !== null && saved.expiresAt <= now();

  const outFor = (saved: SavedSignIn, failure: FailedRenewal) =>
    now() - (saved.expiresAt !== null && saved.expiresAt <= now() ? saved.expiresAt : failure.failedSince);

  const keep = async (account: KeptAccount, force: boolean): Promise<SignInStatus> => {
    const renewedAt = statuses.get(account.instanceId)?.renewedAt ?? null;
    const saved = account.read();
    if (!saved || !account.renew || !saved.refreshable || !renewing() || !(force || due(saved, now(), leftMs, ageMs))) {
      return publish(judge(account, saved, renewedAt));
    }
    const failure = failureOf(account.instanceId, saved);
    if (!force && failure && now() - failure.triedAt < retryEvery(outFor(saved, failure))) return publish(judge(account, saved, renewedAt));
    const triedAt = now();
    try { await account.renew(leftMs); } catch {}
    const after = account.read();
    const improved = Boolean(after && !expiredAt(after) && (after.expiresAt !== saved.expiresAt || (after.renewedAt ?? null) !== (saved.renewedAt ?? null)));
    if (improved ? failed.delete(account.instanceId) : account.renewsEarly || expiredAt(after)) {
      if (!improved) failed.set(account.instanceId, { expiresAt: after?.expiresAt ?? null, failedSince: failure?.failedSince ?? triedAt, triedAt, failures: (failure?.failures ?? 0) + 1 });
      keepFailures();
    }
    return publish(judge(account, after, improved ? now() : renewedAt), true);
  };

  const check = () => checking ??= (async () => {
    let accounts: KeptAccount[];
    try { accounts = options.accounts(); } catch { return; }
    const present = new Set(accounts.map(account => account.instanceId));
    for (const id of statuses.keys()) if (!present.has(id)) statuses.delete(id);
    for (const account of accounts) {
      try { await oneAtATime(`keep:${account.instanceId}`, () => keep(account, false)); } catch {}
    }
  })().finally(() => { checking = null; });

  return {
    start() {
      let accounts: KeptAccount[] = [];
      try { accounts = options.accounts(); } catch {}
      for (const account of accounts) {
        try { publish(judge(account, account.read(), null)); } catch {}
      }
      const first = setTimeout(() => { void check(); }, firstAfterMs);
      const timer = setInterval(() => { void check(); }, everyMs);
      first.unref?.();
      timer.unref?.();
      return () => { clearTimeout(first); clearInterval(timer); };
    },
    check,
    async renew(instanceId) {
      const account = options.accounts().find(candidate => candidate.instanceId === instanceId);
      return account ? oneAtATime(`keep:${instanceId}`, () => keep(account, true)) : null;
    },
    status: () => [...statuses.values()].sort((a, b) => a.instanceId.localeCompare(b.instanceId)),
    signedOut: (instanceId) => {
      const status = statuses.get(instanceId);
      return status?.state === "signed-out" && status.kind !== "claude";
    },
    onChange(listener) { listeners.add(listener); },
  };
}

export function grokRenewalCommand(cli: string): string | null {
  const words = splitCliString(cli);
  const kept = words.filter((word, index) => !word.startsWith("--agent-profile") && words[index - 1] !== "--agent-profile");
  if (!kept.length || kept.some(word => word.includes('"'))) return null;
  return kept.map(word => `"${word}"`).join(" ");
}

const configOf = (value: unknown): Record<string, unknown> => record(value);

export function keptAccounts(instances: InstanceConfigMap, held: (instanceId: string) => boolean, dataDir: string, base: NodeJS.ProcessEnv = process.env): KeptAccount[] {
  const out: KeptAccount[] = [];
  for (const [instanceId, entry] of Object.entries(instances)) {
    const config = configOf(entry.config);
    if (entry.enabled === false || entry.access === "api" || config.requireApiKey === true || config.managed || held(instanceId)) continue;
    const env: Record<string, string | undefined> = { ...base, ...entry.environment };
    const handedOver = existsSync(join(dataDir, "providers", instanceId, "handoff.json"));
    const cli = typeof config.cli === "string" && config.cli.trim() ? config.cli : undefined;
    if (entry.driver === "claudeAgent") {
      const home = env.HOME || homedir();
      const file = claudeCredentialsFile({ ...env, ...(typeof config.configDir === "string" ? { CLAUDE_CONFIG_DIR: config.configDir } : {}) }, home);
      out.push({ instanceId, kind: "claude", handedOver, read: () => {
        const saved = readSavedClaudeSignIn(file);
        return saved.kind === "token" ? { expiresAt: saved.expiresAt, refreshable: saved.refreshable } : null;
      } });
    } else if (entry.driver === "codex" && config.authMode !== "chatgpt-plan") {
      const home = codexHome(env);
      if (!home) continue;
      const command = cli ?? "codex";
      out.push({ instanceId, kind: "codex", handedOver, read: () => readCodexSignIn(home), renewsEarly: true, renew: async () => { await renewCodex(command, env); } });
    } else if (entry.driver === "grokAgent") {
      const file = join(grokHome(env), "auth.json");
      const command = grokRenewalCommand(cli ?? "grok");
      out.push({ instanceId, kind: "grok", handedOver, read: () => readGrokSignIn(file), renew: async (earlyBy) => {
        if (command) await currentGrokLogin(file, command, Date.now() + earlyBy);
      } });
    }
  }
  return out;
}

export function keeperRenewing(file: string): boolean {
  return readJson(file)?.renew === true;
}

export function createSignInRoutes(deps: { keeper: AccountKeeper; file: string; allowed(auth: RequestAuth): boolean }): RouteHandler {
  const view = () => ({ renewing: keeperRenewing(deps.file), accounts: deps.keeper.status() });
  return async ({ req, res, path, method, auth, json, readBody }) => {
    const one = /^\/api\/laterdog\/sign-ins\/([\w.-]+)\/renew$/.exec(path);
    if (path !== "/api/laterdog/sign-ins" && !one) return PASS;
    if (!deps.allowed(auth)) return json(res, 403, { error: "Only the owner can see sign-ins." });
    res.setHeader("cache-control", "no-store");
    if (one) {
      if (method !== "POST") return json(res, 405, { error: "method not allowed" });
      if (!keeperRenewing(deps.file)) return json(res, 409, { error: "Renewals are switched off." });
      const status = await deps.keeper.renew(one[1]!);
      return status ? json(res, 200, status) : json(res, 404, { error: "No such account." });
    }
    if (method === "GET") return json(res, 200, view());
    if (method === "POST") {
      await deps.keeper.check();
      return json(res, 200, view());
    }
    if (method === "PUT") {
      if (!String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) return json(res, 415, { error: "content-type must be application/json" });
      const body = record(await readBody(req, 1024).catch(() => null));
      if (typeof body.renew !== "boolean") return json(res, 400, { error: "renew must be true or false" });
      mkdirSync(dirname(deps.file), { recursive: true, mode: 0o700 });
      writeFileAtomic(deps.file, `${JSON.stringify({ renew: body.renew })}\n`, { mode: 0o600 });
      return json(res, 200, view());
    }
    return json(res, 405, { error: "method not allowed" });
  };
}
