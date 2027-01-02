import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";
import { writeFileAtomic } from "../atomic.ts";
import type { PlanProviderRow, PlanWindow } from "../plan-usage.ts";
import type { ModelSelection, WireAccountRoute } from "../../shared/wire.ts";
import { creditsSpendable } from "../../shared/spendable-credits.ts";
import { resetInstant } from "./usage-limit.ts";
import type { ProviderSnapshot } from "../contracts.ts";
import { checkUnknown } from "./cli-version.ts";
import { NEARLY_EMPTY_PERCENT, roomTier } from "./account-spread.ts";
import { choiceReadyAt, decideAccount, idleOn, paysPastPlan, shownRoute, waitingOnExhaustedAccount, type AccountChoice, type AccountChoiceInput, type Blocked, type ExhaustedWait, type Ran } from "./account-choice.ts";
import { modelFamily } from "../../shared/model-family.ts";
import { SETUP_STOP, limitHit, modelLimitName, modelRestKey, restModel, restOwner, sameModel } from "./account-limits.ts";
import { sameModelId } from "./model-change.ts";
import { noteAccount, type AccountAbout, type BenchWhy } from "./account-journal.ts";
import { STOPPED_HELPERS_NOTE } from "./resume-helpers.ts";
import { knownRestWhy, restWhy, type RestWhy } from "../../shared/account-rest-why.ts";

export { NEARLY_EMPTY_PERCENT, SETUP_STOP };

export const BATTERY_DRIVERS: readonly string[] = ["claudeAgent", "codex", "antigravityAgent", "geminiAgent"];

export type GoogleKeyUse = "free" | "paid";

const ALWAYS_LISTED: readonly string[] = ["claudeAgent", "codex"];

export const DEFAULT_REST_MS = 5 * 60 * 60 * 1000;
export const SETUP_REST_MS = 30 * 60 * 1000;
export const SIGNED_OUT_REST_MS = 30 * 24 * 60 * 60 * 1000;
export const USAGE_FRESH_MS = 2 * 60 * 1000;
export const USAGE_REFRESH_WAIT_MS = 10_000;
const MAX_AWAY = 500;
const MAX_TURNS = 2_000;
const MAX_PLACED = 2_000;
const MAX_RAN = 500;
export const SPREAD_WARM_MS = 30 * 60 * 1000;

export const CONTINUE_AFTER_SWITCH =
  "[later.dog note, not typed by the person: this conversation moved to another account partway through your last turn. " +
  "Anything that turn already did (files written, commands run) is still in place, but its tool results are not in this session. " +
  "First check the current state, then continue the person's last request from where it stopped without redoing finished work. " +
  `${STOPPED_HELPERS_NOTE} ` +
  "There is no need to mention the move.]";

export const CONTINUE_AFTER_RESET =
  "[later.dog note, not typed by the person: your last turn was paused partway and carries on now. " +
  "Anything that turn already did (files written, commands run) is still in place, though its tool results may not be in this session. " +
  "First check the current state, then continue the person's last request from where it stopped without redoing finished work. " +
  `${STOPPED_HELPERS_NOTE} ` +
  "There is no need to mention the pause.]";

const UNSURE_RESULTS = /(?:but|though) its tool results (?:are not|may not be) in this session\./;

export function noteForResumedSession(text: string): string {
  return [CONTINUE_AFTER_SWITCH, CONTINUE_AFTER_RESET].reduce((next, note) => next.replace(note, () =>
    note.replace(UNSURE_RESULTS, "and its tool results are in this session, so use them instead of running or reading the same things again.")), text);
}

export interface AccountBatteryConfig {
  enabled: boolean;
  order: Record<string, string[]>;
  auto?: boolean;
  sequence?: string[];
  googleKeys?: Record<string, GoogleKeyUse>;
}

export function googleKeyUse(config: AccountBatteryConfig | undefined, instanceId: string): GoogleKeyUse | undefined {
  const use = config?.googleKeys && Object.hasOwn(config.googleKeys, instanceId) ? config.googleKeys[instanceId] : undefined;
  return use === "free" || use === "paid" ? use : undefined;
}

export type AccountBatteryPatch = Partial<AccountBatteryConfig>;

export type PlanReading = (instanceId: string) => PlanProviderRow | undefined;

export interface BatteryAccount {
  instanceId: string;
  driverKind: string;
  displayName?: string;
  enabled: boolean;
  eligible: boolean;
  signedIn?: boolean;
  email?: string;
  models: readonly string[];
  defaultModel?: string;
}

export function signingInRest(rest: (Rest & { sharedWith?: string }) | undefined, now: number): Rest & { sharedWith?: string } {
  const kept = rest && restWhy(rest) !== "usage" ? rest : undefined;
  return { since: kept?.since ?? new Date(now).toISOString(), until: kept?.until ?? new Date(now + SIGNED_OUT_REST_MS).toISOString(), kind: SETUP_STOP, why: "signedOut" };
}

export function signedInReading(snapshot: ProviderSnapshot): { signedIn?: boolean } {
  if (checkUnknown(snapshot)) return {};
  return { signedIn: snapshot.state !== "unavailable" && snapshot.authenticated !== false };
}

export interface Rest {
  until: string;
  kind?: string;
  model?: string;
  estimated?: boolean;
  since: string;
  reading?: string;
  why?: RestWhy;
}

export interface Quota {
  resetsAt?: string;
  kind?: string;
  scope?: "model";
}

export interface BatteryTurn {
  generation: string;
  instanceId: string;
  requestMessageId?: string;
  rerun?: (continuation: string | null) => Promise<unknown>;
  pending?: boolean;
}

export interface BatteryRerun {
  turn: BatteryTurn;
  from: BatteryAccount;
  to: BatteryAccount;
  rest?: Rest;
  reason?: typeof SETUP_STOP | "usage_limit";
}

export interface BatteryStatus {
  enabled: boolean;
  auto: boolean;
  order: Record<string, string[]>;
  sequence: string[];
  resting: Record<string, Rest & { sharedWith?: string }>;
  modelResting: Record<string, ModelRestShown[]>;
  routed: Record<string, WireAccountRoute>;
  fromNextMessage: Record<string, WireAccountRoute>;
  ranModel: Record<string, string>;
  googleKeys?: Record<string, GoogleKeyUse>;
  troubles?: Record<string, AccountTrouble[]>;
}

export type TroubleKind = "usage_limit" | "sign_in" | "rate_limit" | "overloaded";

export interface AccountTrouble {
  kind: TroubleKind;
  count: number;
  chats: number;
  since: string;
  last: string;
  detail?: string;
}

export const TROUBLE_KEYS_MAX = 200;
export const TROUBLE_CHATS_MAX = 500;

const SIGN_IN_TROUBLE = /sign(?:ing|ed)? ?in again|not signed in|isn't signed in|needs signing in|log(?:ged)? ?in again|authenticat|unauthori[sz]ed|\b401\b|token (?:has )?expired|oauth/i;
const RATE_TROUBLE = /rate[ _-]?limit|too many requests|\b429\b|sending too fast/i;
const BUSY_TROUBLE = /overloaded|\b529\b|model is busy|capacity/i;

export function troubleKind(input: { quota?: unknown; setup?: boolean; message?: string }): TroubleKind | undefined {
  if (input.quota) return "usage_limit";
  const text = input.message ?? "";
  if (input.setup || SIGN_IN_TROUBLE.test(text)) return "sign_in";
  if (RATE_TROUBLE.test(text)) return "rate_limit";
  if (BUSY_TROUBLE.test(text)) return "overloaded";
  return undefined;
}

export interface TroubleRepeats {
  count: number;
  since: number;
  kind: TroubleKind;
  instanceId: string;
}

export interface TroubleRow {
  id: string;
  role: string;
  kind: string;
  at: number;
  turnSucceeded?: boolean;
  tool?: { name?: string; ok?: boolean; quota?: { instanceId?: string }; repeats?: { count: number; since: number; kind: string; instanceId: string } };
}

export function earlierTrouble<M extends TroubleRow>(path: readonly M[], instanceId: string, kind: TroubleKind): { row: M; repeats: TroubleRepeats } | undefined {
  const succeeded = path.findLastIndex((message) => message.role === "bot" && message.turnSucceeded === true);
  const row = path.slice(succeeded + 1).findLast((message) => message.role === "bot" && message.kind === "activity" && message.tool?.ok === false &&
    (message.tool.name ?? "").startsWith("error:") && (message.tool.repeats
      ? message.tool.repeats.instanceId === instanceId && message.tool.repeats.kind === kind
      : kind === "usage_limit" && message.tool.quota?.instanceId === instanceId));
  if (!row) return undefined;
  const before = row.tool?.repeats;
  return { row, repeats: { count: (before?.count ?? 1) + 1, since: before?.since ?? row.at, kind, instanceId } };
}

export function foldedTroubleTool(tool: { name?: string; detail?: string }): { name: string; ok: true; statusLine: "folded"; detail?: string } {
  return { name: (tool.name ?? "").replace(/^error:\s*/, ""), ok: true, statusLine: "folded", ...(tool.detail ? { detail: tool.detail } : {}) };
}

interface TroubleEntry {
  instanceId: string;
  kind: TroubleKind;
  count: number;
  chats: Set<string>;
  since: number;
  last: number;
  detail?: string;
}

export class AccountTroubles {
  readonly #entries = new Map<string, TroubleEntry>();
  readonly #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  note(instanceId: string, kind: TroubleKind, threadId: string, detail?: string): AccountTrouble {
    const key = `${instanceId}\u0000${kind}`;
    const now = this.#now();
    const entry = this.#entries.get(key) ?? { instanceId, kind, count: 0, chats: new Set<string>(), since: now, last: now };
    this.#entries.delete(key);
    entry.count += 1;
    entry.last = now;
    if (entry.chats.size < TROUBLE_CHATS_MAX) entry.chats.add(threadId);
    if (detail?.trim()) entry.detail = detail.trim().slice(0, 300);
    this.#entries.set(key, entry);
    while (this.#entries.size > TROUBLE_KEYS_MAX) this.#entries.delete(this.#entries.keys().next().value!);
    return shownTrouble(entry);
  }

  clear(instanceId: string, kinds?: readonly TroubleKind[]): boolean {
    let cleared = false;
    for (const [key, entry] of this.#entries) {
      if (entry.instanceId !== instanceId || (kinds && !kinds.includes(entry.kind))) continue;
      this.#entries.delete(key);
      cleared = true;
    }
    return cleared;
  }

  any(): boolean {
    return this.#entries.size > 0;
  }

  shown(): Record<string, AccountTrouble[]> {
    const out: Record<string, AccountTrouble[]> = {};
    for (const entry of this.#entries.values()) (out[entry.instanceId] ??= []).push(shownTrouble(entry));
    return out;
  }
}

function shownTrouble(entry: TroubleEntry): AccountTrouble {
  return { kind: entry.kind, count: entry.count, chats: entry.chats.size, since: new Date(entry.since).toISOString(), last: new Date(entry.last).toISOString(),
    ...(entry.detail ? { detail: entry.detail } : {}) };
}

export interface ModelRestShown {
  model: string;
  label: string;
  until: string;
  since: string;
  kind?: string;
  estimated?: true;
  sharedWith?: string;
}

function modelRestsShown(rests: ReadonlyArray<Rest & { sharedWith?: string }>): ModelRestShown[] {
  return rests.flatMap((rest) => {
    const model = restModel(rest);
    if (!model) return [];
    return [{
      model, label: limitHit(rest).label, until: rest.until, since: rest.since,
      ...(rest.kind ? { kind: rest.kind } : {}), ...(rest.estimated ? { estimated: true as const } : {}), ...(rest.sharedWith ? { sharedWith: rest.sharedWith } : {}),
    }];
  });
}

const restSchema = z.object({
  until: z.string().max(64),
  kind: z.string().max(40).optional(),
  model: z.string().max(80).optional(),
  estimated: z.boolean().optional(),
  since: z.string().max(64),
  reading: z.string().max(512).optional(),
  why: z.unknown().transform(knownRestWhy).optional(),
});
const stateSchema = z.object({
  version: z.literal(1),
  resting: z.record(z.string(), restSchema).default({}),
  away: z.record(z.string(), z.object({
    from: z.string(), at: z.string(), to: z.string().optional(), ranOut: z.string().optional(), pick: z.string().optional(), on: z.string().optional(),
    why: z.enum(["limit", "signIn", "signedOut", "off"]).optional(),
  })).default({}),
  placed: z.record(z.string(), z.object({ on: z.string(), at: z.string(), from: z.string().optional(), picked: z.string().optional() })).default({}),
  hand: z.record(z.string(), z.string()).default({}),
  ran: z.record(z.string(), z.object({ on: z.string(), model: z.string(), at: z.string(), picked: z.object({ instanceId: z.string(), model: z.string() }).optional() })).default({}),
  chose: z.record(z.string(), z.string()).default({}),
  credited: z.record(z.string(), z.object({ on: z.string(), until: z.string() })).default({}),
  toldSignedOut: z.array(z.string()).default([]),
});
type BatteryState = z.output<typeof stateSchema>;

export interface PickedModel {
  instanceId: string;
  model: string;
}

const samePick = (a: PickedModel, b: PickedModel): boolean =>
  a.instanceId === b.instanceId && sameModelId(a.model, b.model);

const emptyState = (): BatteryState => ({ version: 1, resting: {}, away: {}, placed: {}, hand: {}, ran: {}, chose: {}, credited: {}, toldSignedOut: [] });

function readState(file: string | undefined): BatteryState {
  if (!file || !existsSync(file)) return emptyState();
  try {
    const parsed = stateSchema.safeParse(JSON.parse(readFileSync(file, "utf8")));
    return parsed.success ? withoutSignedOutRests(withModelRestsApart(parsed.data)) : emptyState();
  } catch {
    return emptyState();
  }
}

function withoutSignedOutRests(state: BatteryState): BatteryState {
  for (const [key, rest] of Object.entries(state.resting)) if (rest.why === "signedOut") delete state.resting[key];
  return state;
}

function withModelRestsApart(state: BatteryState): BatteryState {
  for (const [key, rest] of Object.entries(state.resting)) {
    const model = restModel(rest);
    if (!model || restOwner(key) !== key) continue;
    delete state.resting[key];
    state.resting[modelRestKey(key, model)] ??= { ...rest, model };
  }
  return state;
}

export function batteryOrder(config: AccountBatteryConfig | undefined, accounts: readonly BatteryAccount[]): Record<string, string[]> {
  const order: Record<string, string[]> = {};
  for (const driver of BATTERY_DRIVERS) {
    const eligible = accounts.filter((account) => account.driverKind === driver && account.eligible).map((account) => account.instanceId);
    const saved = (config?.order?.[driver] ?? []).filter((id) => eligible.includes(id));
    if (eligible.length || ALWAYS_LISTED.includes(driver)) order[driver] = [...new Set([...saved, ...eligible])];
  }
  return order;
}

export function restApplies(rest: Rest | undefined, model: string | undefined, now: number): boolean {
  if (!rest || !(Date.parse(rest.until) > now)) return false;
  const limited = restModel(rest);
  return limited === undefined || (model !== undefined && sameModel(model, limited));
}

const sameLogin = (a: BatteryAccount, b: BatteryAccount) =>
  Boolean(a.driverKind === b.driverKind && a.email && b.email && a.email.trim().toLowerCase() === b.email.trim().toLowerCase());

function restOn(instanceId: string, model: string | undefined, resting: Readonly<Record<string, Rest>>, now: number): Rest | undefined {
  const whole = resting[instanceId];
  if (restApplies(whole, model, now)) return whole;
  const one = model === undefined ? undefined : resting[modelRestKey(instanceId, model)];
  return restApplies(one, model, now) ? one : undefined;
}

export function activeRest(
  account: BatteryAccount,
  model: string | undefined,
  accounts: readonly BatteryAccount[],
  resting: Readonly<Record<string, Rest>>,
  now: number,
): (Rest & { sharedWith?: string }) | undefined {
  const own = restOn(account.instanceId, model, resting, now);
  if (own) return own;
  for (const other of accounts) {
    if (other.instanceId === account.instanceId || !sameLogin(account, other)) continue;
    const shared = restOn(other.instanceId, model, resting, now);
    if (shared) return { ...shared, sharedWith: other.instanceId };
  }
  return undefined;
}

export function accountRests(
  account: BatteryAccount,
  accounts: readonly BatteryAccount[],
  resting: Readonly<Record<string, Rest>>,
  now: number,
): Array<Rest & { sharedWith?: string }> {
  const found: Array<Rest & { sharedWith?: string }> = [];
  const whole = activeRest(account, undefined, accounts, resting, now);
  if (whole) found.push(whole);
  const owners = [account, ...accounts.filter((other) => other.instanceId !== account.instanceId && sameLogin(account, other))];
  for (const owner of owners) {
    for (const [key, rest] of Object.entries(resting)) {
      const model = restModel(rest);
      if (!model || restOwner(key) !== owner.instanceId || !(Date.parse(rest.until) > now)) continue;
      if (found.some((seen) => seen.model !== undefined && sameModel(seen.model, model))) continue;
      found.push(owner === account ? { ...rest, model } : { ...rest, model, sharedWith: owner.instanceId });
    }
  }
  return found;
}

interface PickInput {
  config: AccountBatteryConfig | undefined;
  selection: ModelSelection;
  accounts: readonly BatteryAccount[];
  resting: Readonly<Record<string, Rest>>;
  now: number;
  usage?: PlanReading;
  preferred?: readonly ModelSelection[];
}

export function percentLeft(row: PlanProviderRow | undefined, now: number): number | undefined {
  if (!row?.ok) return undefined;
  const left = [row.fiveHour, row.weekly].filter((window) => window.available && window.usedPercent !== null).map((window) => {
    const reset = window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN;
    return reset <= now ? 100 : Math.min(100, Math.max(0, 100 - window.usedPercent!));
  });
  return left.length ? Math.min(...left) : undefined;
}

export const USED_UP_PERCENT = 99.5;

export function usedUpRest(row: PlanProviderRow | undefined, now: number): Rest | undefined {
  if (!row?.ok || creditsSpendable(row.credits)) return undefined;
  const full = [{ kind: "session", window: row.fiveHour }, { kind: "weekly", window: row.weekly }]
    .map(({ kind, window }) => ({ kind, used: window.available ? window.usedPercent : null, reset: window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN }))
    .filter(({ used, reset }) => used !== null && used >= USED_UP_PERCENT && reset > now)
    .sort((a, b) => b.reset - a.reset)[0];
  return full ? { until: new Date(full.reset).toISOString(), kind: full.kind, since: new Date(now).toISOString() } : undefined;
}

interface Reading {
  usedPercent: number | null;
  resetsAt: string | null;
}

const resetOf = (window: Reading) => window.resetsAt ? Date.parse(window.resetsAt) : Number.NaN;

export function usedUpModelRests(row: PlanProviderRow | undefined, now: number): Rest[] {
  if (!row?.ok || row.driver !== "claude") return [];
  return row.models.flatMap((model) => {
    const full = model.windows.filter((window) => window.usedPercent >= USED_UP_PERCENT && resetOf(window) > now)
      .sort((a, b) => resetOf(b) - resetOf(a))[0];
    return full
      ? [{ until: new Date(resetOf(full)).toISOString(), kind: full.label === "5-hour" ? "session" : "weekly", model: model.name, since: new Date(now).toISOString() }]
      : [];
  });
}

function readingsUnder(row: PlanProviderRow | undefined, rest: Pick<Rest, "kind" | "model">): Reading[] {
  if (!row?.ok) return [];
  const model = restModel(rest);
  if (model) {
    const label = rest.kind === "session" ? "5-hour" : "Weekly";
    return row.models.filter((entry) => sameModel(entry.name, model)).flatMap((entry) => entry.windows.filter((window) => window.label === label));
  }
  const shown = (window: PlanWindow): Reading => ({ usedPercent: window.available ? window.usedPercent : null, resetsAt: window.resetsAt });
  if (rest.kind === "session") return [shown(row.fiveHour)];
  if (rest.kind === "weekly") return [shown(row.weekly)];
  return rest.kind === undefined || rest.kind === "usage" ? [shown(row.fiveHour), shown(row.weekly)] : [];
}

export function endsByReset(rest: Rest, row: PlanProviderRow | undefined): Rest {
  const resets = readingsUnder(row, rest).map(resetOf);
  if (!resets.length || resets.some(Number.isNaN)) return rest;
  const reset = Math.max(...resets);
  return reset > Date.parse(rest.since) && reset < Date.parse(rest.until) ? { ...rest, until: new Date(reset).toISOString() } : rest;
}

export function withReadings(
  resting: Readonly<Record<string, Rest>>,
  accounts: readonly BatteryAccount[],
  usage: PlanReading | undefined,
  now: number,
): Record<string, Rest> {
  if (!usage) return { ...resting };
  const merged: Record<string, Rest> = Object.fromEntries(Object.entries(resting).map(([key, rest]) => [key, endsByReset(rest, usage(restOwner(key)))]));
  for (const account of accounts) {
    const row = usage(account.instanceId);
    const reading = usedUpRest(row, now);
    const own = merged[account.instanceId];
    const ownApplies = restApplies(own, undefined, now);
    if (reading && !(ownApplies && own!.kind === SETUP_STOP) && (!ownApplies || Date.parse(reading.until) > Date.parse(own!.until))) {
      merged[account.instanceId] = reading;
    }
    for (const full of usedUpModelRests(row, now)) {
      const key = modelRestKey(account.instanceId, full.model!);
      const kept = merged[key];
      if (!kept || !(Date.parse(kept.until) > now) || Date.parse(full.until) > Date.parse(kept.until)) merged[key] = full;
    }
  }
  return merged;
}

const KINDS_A_READING_SHOWS: ReadonlySet<string | undefined> = new Set([undefined, "usage", "session", "weekly"]);
const KINDS_OF_ONE_WINDOW: ReadonlySet<string | undefined> = new Set(["session", "weekly"]);
const RESET_ROLL_TOLERANCE_MS = 60_000;

interface SavedQuotaReading {
  windows: Array<{ usedPercent: number; resetsAt: string | null }>;
  paid: boolean;
}

function savedQuotaReading(value: string | undefined): SavedQuotaReading | undefined {
  if (!value) return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed) || parsed.length < 5 || (parsed.length - 3) % 2 !== 0) return undefined;
    const paid = parsed[parsed.length - 3];
    if (typeof paid !== "boolean") return undefined;
    const windows: Array<{ usedPercent: number; resetsAt: string | null }> = [];
    for (let i = 0; i < parsed.length - 3; i += 2) {
      const used = parsed[i];
      const reset = parsed[i + 1];
      if (typeof used !== "number" || !Number.isFinite(used) || (reset !== null && typeof reset !== "string")) return undefined;
      windows.push({ usedPercent: used, resetsAt: reset });
    }
    return { windows, paid };
  } catch {
    return undefined;
  }
}

function windowReset(before: { usedPercent: number; resetsAt: string | null }, after: Reading, now: number): boolean {
  if (after.usedPercent === null) return false;
  const beforeReset = before.resetsAt ? Date.parse(before.resetsAt) : Number.NaN;
  const afterReset = after.resetsAt ? Date.parse(after.resetsAt) : Number.NaN;
  const passed = Number.isFinite(beforeReset) && beforeReset <= now;
  const rolled = Number.isFinite(beforeReset) && Number.isFinite(afterReset) && afterReset > beforeReset + RESET_ROLL_TOLERANCE_MS;
  return passed || rolled || after.usedPercent <= NEARLY_EMPTY_PERCENT;
}

function unnamedRestReset(row: PlanProviderRow | undefined, rest: Rest, now: number): boolean {
  const reading = quotaReading(row, rest);
  if (!reading?.hasRoom || reading.key === rest.reading) return false;
  const saved = savedQuotaReading(rest.reading);
  const current = readingsUnder(row, rest);
  if (!saved || saved.windows.length !== current.length) return false;
  if (!saved.paid && creditsSpendable(row?.credits)) return true;
  const nearFull = 100 - NEARLY_EMPTY_PERCENT;
  return saved.windows.some((before, index) => {
    const after = current[index]!;
    return before.usedPercent >= nearFull && after.usedPercent !== null && after.usedPercent < nearFull && windowReset(before, after, now);
  });
}

function namedRestStillClimbing(row: PlanProviderRow | undefined, rest: Rest, now: number): boolean {
  const saved = savedQuotaReading(rest.reading);
  const current = readingsUnder(row, rest);
  if (!saved || saved.windows.length !== current.length) return false;
  if (restModel(rest) === undefined && !saved.paid && creditsSpendable(row?.credits)) return false;
  return saved.windows.every((before, index) => {
    const after = current[index]!;
    if (after.usedPercent === null || after.usedPercent < before.usedPercent) return false;
    const beforeReset = before.resetsAt ? Date.parse(before.resetsAt) : Number.NaN;
    const afterReset = after.resetsAt ? Date.parse(after.resetsAt) : Number.NaN;
    const passed = Number.isFinite(beforeReset) && beforeReset <= now;
    const rolled = Number.isFinite(beforeReset) && Number.isFinite(afterReset) && afterReset > beforeReset + RESET_ROLL_TOLERANCE_MS;
    return !passed && !rolled;
  });
}

function quotaReading(row: PlanProviderRow | undefined, rest: Pick<Rest, "kind" | "model">) {
  const readings = readingsUnder(row, rest);
  if (!row || !readings.length || readings.some((reading) => reading.usedPercent === null)) return undefined;
  const balance = row.credits?.balance == null ? NaN : Number(row.credits.balance);
  const paidRoom = restModel(rest) === undefined && creditsSpendable(row.credits);
  return {
    key: JSON.stringify([...readings.flatMap((reading) => [reading.usedPercent, reading.resetsAt]), creditsSpendable(row.credits), row.credits?.unlimited, Number.isFinite(balance) ? balance : null]),
    hasRoom: paidRoom || readings.every((reading) => reading.usedPercent! < USED_UP_PERCENT),
  };
}

function leftUnder(row: PlanProviderRow | undefined, rest: Rest, now: number): number | undefined {
  if (restModel(rest) === undefined) return percentLeft(row, now);
  const readings = readingsUnder(row, rest);
  if (!readings.length || readings.some((reading) => reading.usedPercent === null)) return undefined;
  return Math.min(...readings.map((reading) => resetOf(reading) <= now ? 100 : 100 - reading.usedPercent!));
}

export function readingsDisprove(
  resting: Readonly<Record<string, Rest>>,
  usage: PlanReading | undefined,
  usageAt: ((instanceId: string) => number | undefined) | undefined,
  now: number,
): string[] {
  return Object.entries(resting).filter(([key, rest]) => {
    if (restModel(rest) === undefined && !KINDS_A_READING_SHOWS.has(rest.kind)) return false;
    const instanceId = restOwner(key);
    const readAt = usageAt?.(instanceId);
    if (readAt === undefined || !(readAt > Date.parse(rest.since))) return false;
    const row = usage?.(instanceId);
    if (rest.estimated) {
      const left = leftUnder(row, rest, now);
      return left !== undefined && left > NEARLY_EMPTY_PERCENT;
    }
    if (restModel(rest) === undefined && !KINDS_OF_ONE_WINDOW.has(rest.kind)) return unnamedRestReset(row, rest, now);
    const reading = quotaReading(row, rest);
    return reading?.hasRoom === true && reading.key !== rest.reading && !namedRestStillClimbing(row, rest, now);
  }).map(([key]) => key);
}

export function rankOrder(order: Record<string, string[]>, input: Omit<PickInput, "config" | "selection">): Record<string, string[]> {
  const ranked: Record<string, string[]> = {};
  for (const [driver, ids] of Object.entries(order)) {
    const scores = new Map(ids.map((id, index) => {
      const account = input.accounts.find((candidate) => candidate.instanceId === id);
      const asleep = Boolean(account && activeRest(account, undefined, input.accounts, input.resting, input.now));
      return [id, { asleep, left: asleep ? undefined : percentLeft(input.usage?.(id), input.now), index }] as const;
    }));
    ranked[driver] = [...ids].sort((a, b) => {
      const x = scores.get(a)!;
      const y = scores.get(b)!;
      return Number(x.asleep) - Number(y.asleep) || roomTier(x.left) - roomTier(y.left) ||
        (y.left ?? 0) - (x.left ?? 0) || x.index - y.index;
    });
  }
  return ranked;
}

export function batteryEnabled(config: AccountBatteryConfig | undefined, accounts: readonly BatteryAccount[]): boolean {
  if (config?.enabled !== undefined) return config.enabled;
  return accounts.filter((account) => BATTERY_DRIVERS.includes(account.driverKind) && account.eligible &&
    account.enabled && account.signedIn !== false).length >= 2;
}

export function effectiveOrder(input: Omit<PickInput, "selection">): Record<string, string[]> {
  const order = batteryOrder(input.config, input.accounts);
  return batteryEnabled(input.config, input.accounts) && input.config?.auto ? rankOrder(order, input) : order;
}

export function batterySequence(input: Omit<PickInput, "selection">): string[] {
  const ids = Object.values(batteryOrder(input.config, input.accounts)).flat();
  const saved = (input.config?.sequence ?? []).filter((id) => ids.includes(id));
  const sequence = [...new Set([...saved, ...ids])];
  return batteryEnabled(input.config, input.accounts) && input.config?.auto
    ? rankOrder({ all: sequence }, input).all! : sequence;
}

export function chosenModelOn(account: BatteryAccount, accounts: readonly BatteryAccount[], preferred: readonly ModelSelection[] | undefined): string | undefined {
  const offers = (model: string) => account.models.length === 0 || account.models.includes(model);
  const exact = preferred?.find((entry) => entry.instanceId === account.instanceId && offers(entry.model));
  if (exact) return exact.model;
  return preferred?.find((entry) => accounts.find((candidate) => candidate.instanceId === entry.instanceId)?.driverKind === account.driverKind &&
    account.models.includes(entry.model))?.model;
}

export function passesOnAccount(account: BatteryAccount | undefined, own: BatteryAccount | undefined, current: string): boolean {
  return Boolean(account?.eligible && account.signedIn !== false && own && own.driverKind === account.driverKind && account.instanceId !== current);
}

export function adjustsSignedOut(from: ModelSelection, to: ModelSelection, sent: unknown, signedIn: boolean | undefined): boolean {
  return signedIn === false && from.instanceId === to.instanceId && (sent as { accountByHand?: unknown } | undefined)?.accountByHand !== true;
}

export function selectionOnAccount(
  selection: ModelSelection,
  account: BatteryAccount,
  accounts: readonly BatteryAccount[],
  preferred?: readonly ModelSelection[],
): ModelSelection {
  const from = accounts.find((candidate) => candidate.instanceId === selection.instanceId);
  return from?.driverKind === account.driverKind
    ? { ...selection, instanceId: account.instanceId }
    : { instanceId: account.instanceId, model: chosenModelOn(account, accounts, preferred) ?? account.defaultModel ?? account.models[0] ?? selection.model };
}

const ENGINE_NAMES: Readonly<Record<string, string>> = { claudeAgent: "Claude", codex: "Codex", antigravityAgent: "Antigravity", geminiAgent: "Gemini" };

export function engineName(driverKind: string): string {
  return ENGINE_NAMES[driverKind] ?? driverKind;
}

export function recharges(account: BatteryAccount | undefined, rest: Rest | undefined): boolean {
  return Boolean(account?.enabled && account.signedIn !== false && rest?.kind !== SETUP_STOP);
}

export function crossEngineNotice(
  from: BatteryAccount | undefined,
  to: BatteryAccount | undefined,
  verb: "Continuing" | "Running",
): string | undefined {
  if (!from || !to || from.driverKind === to.driverKind) return undefined;
  return `${engineName(from.driverKind)} is recharging. ${verb} on ${engineName(to.driverKind)}.`;
}

export function pickAccount(input: PickInput): BatteryAccount | undefined {
  const { config, selection, accounts } = input;
  if (!batteryEnabled(config, accounts)) return undefined;
  const own = accounts.find((account) => account.instanceId === selection.instanceId);
  if (!own?.eligible) return undefined;
  const choice = decideAccount({
    chosen: selection, accounts, keepGoing: true, resting: input.resting, now: input.now, order: batterySequence(input),
    ...(input.usage ? { usage: input.usage } : {}), ...(input.preferred ? { preferred: input.preferred } : {}),
  });
  return choice.kind === "waiting" ? undefined : accounts.find((account) => account.instanceId === choice.run.instanceId);
}

export function routeSelection(input: Parameters<typeof pickAccount>[0]): ModelSelection {
  const account = pickAccount(input);
  return !account || account.instanceId === input.selection.instanceId
    ? input.selection
    : selectionOnAccount(input.selection, account, input.accounts, input.preferred);
}

export function checkBatteryConfig(
  patch: AccountBatteryPatch,
  accounts: readonly BatteryAccount[],
  current?: AccountBatteryConfig,
): { ok: true; config: AccountBatteryConfig } | { ok: false; error: string } {
  let order = current?.order ?? {};
  if (patch.order !== undefined) {
    order = {};
    for (const [driver, ids] of Object.entries(patch.order)) {
      if (!BATTERY_DRIVERS.includes(driver)) return { ok: false, error: "The token battery works with Claude, ChatGPT, Antigravity and Gemini accounts only." };
      const unknown = ids.find((id) => !accounts.some((account) => account.instanceId === id && account.driverKind === driver && account.eligible));
      if (unknown !== undefined) return { ok: false, error: `“${unknown}” is not an eligible subscription account here. Refresh the list and try again.` };
      order[driver] = [...new Set(ids)];
    }
  }
  const sequence = patch.sequence ?? current?.sequence;
  if (sequence?.some((id) => !accounts.some((account) => account.instanceId === id && account.eligible))) {
    return { ok: false, error: "An account in this order is unavailable. Refresh the list and try again." };
  }
  const auto = patch.auto ?? current?.auto;
  let googleKeys = current?.googleKeys;
  if (patch.googleKeys !== undefined) {
    googleKeys = {};
    for (const [id, use] of Object.entries(patch.googleKeys)) {
      if (use !== "free" && use !== "paid") return { ok: false, error: "Choose free tier or paid use for a Gemini key." };
      if (!accounts.some((account) => account.instanceId === id && account.driverKind === "geminiAgent")) {
        return { ok: false, error: `“${id}” is not a Gemini account here. Refresh the list and try again.` };
      }
      googleKeys[id] = use;
    }
  }
  const keys = googleKeys && (patch.googleKeys !== undefined || Object.keys(googleKeys).length) ? { googleKeys } : {};
  return { ok: true, config: { enabled: patch.enabled ?? batteryEnabled(current, accounts), order, ...(auto === undefined ? {} : { auto }), ...(sequence === undefined ? {} : { sequence: [...new Set(sequence)] }), ...keys } };
}

export function withoutAccount(config: AccountBatteryConfig | undefined, instanceId: string): AccountBatteryConfig | undefined {
  if (!config || (!Object.values(config.order ?? {}).some((ids) => ids.includes(instanceId)) && !config.sequence?.includes(instanceId) && googleKeyUse(config, instanceId) === undefined)) return undefined;
  const keys = Object.entries(config.googleKeys ?? {}).filter(([id]) => id !== instanceId);
  return {
    enabled: config.enabled,
    order: Object.fromEntries(Object.entries(config.order).map(([driver, ids]) => [driver, ids.filter((id) => id !== instanceId)])),
    ...(config.auto === undefined ? {} : { auto: config.auto }),
    ...(config.sequence === undefined ? {} : { sequence: config.sequence.filter((id) => id !== instanceId) }),
    ...(keys.length ? { googleKeys: Object.fromEntries(keys) as Record<string, GoogleKeyUse> } : {}),
  };
}

export function planResetAt(row: PlanProviderRow | undefined, kind: string | undefined, now: number): string | undefined {
  if (!row?.ok) return undefined;
  const windows = [
    { name: "session", usedPercent: row.fiveHour.usedPercent, resetsAt: row.fiveHour.resetsAt },
    { name: "weekly", usedPercent: row.weekly.usedPercent, resetsAt: row.weekly.resetsAt },
    ...row.extra.map((extra) => ({ name: extra.label.toLowerCase(), usedPercent: extra.usedPercent, resetsAt: extra.resetsAt })),
    ...row.models.flatMap((model) => model.windows.map((window) => ({
      name: `${model.name} ${window.label}`.toLowerCase(), usedPercent: window.usedPercent, resetsAt: window.resetsAt,
    }))),
  ].filter((window) => window.resetsAt && Date.parse(window.resetsAt) > now);
  const named = kind ? windows.find((window) => window.name.includes(kind.toLowerCase())) : undefined;
  if (named?.resetsAt) return resetInstant(named.resetsAt, now);
  const full = windows.filter((window) => (window.usedPercent ?? 0) >= USED_UP_PERCENT).map((window) => window.resetsAt!).sort();
  return full.length ? resetInstant(full.at(-1), now) : undefined;
}

export function resetLabel(until: string, now: number, timeZone?: string): string {
  const { day, time } = resetParts(until, now, timeZone);
  return day ? `${day}, ${time}` : time;
}

function resetPhrase(until: string, now: number, timeZone?: string): string {
  const { day, time } = resetParts(until, now, timeZone);
  return day ? `${day} at ${time}` : `at ${time}`;
}

function resetParts(until: string, now: number, timeZone?: string): { day?: string; time: string } {
  const at = new Date(until);
  const plain = (text: string) => text.replace(/[\u202f\u00a0]/g, " ");
  const date = (value: Date) => new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "numeric", day: "numeric" }).format(value);
  const time = plain(new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", minute: "2-digit" }).format(at));
  if (date(at) === date(new Date(now))) return { time };
  return { day: plain(new Intl.DateTimeFormat("en-US", { timeZone, month: "short", day: "numeric" }).format(at)), time };
}

export function limitRowToReplace<M extends { id: string; role: string; kind: string; tool?: { name?: string; ok?: boolean } }>(
  path: readonly M[], requestMessageId: string | undefined,
): M | null {
  if (!requestMessageId) return null;
  const start = path.findIndex((message) => message.id === requestMessageId);
  if (start === -1) return null;
  return path.slice(start + 1).findLast((message) => message.role === "bot" && message.kind === "activity" &&
    message.tool?.ok === false && (message.tool.name ?? "").startsWith("error:")) ?? null;
}

const LIMIT_NAMES: ReadonlyMap<string, string> = new Map([
  ["session", "5-hour"], ["daily", "daily"], ["weekly", "weekly"], ["monthly", "monthly"],
]);

export function outOfUsage(name: string, rest: Rest | undefined, now: number, timeZone?: string): string {
  const limit = (rest && restModel(rest)) ?? (rest?.kind ? LIMIT_NAMES.get(rest.kind) : undefined);
  const known = rest && !rest.estimated && Date.parse(rest.until) > now ? rest.until : undefined;
  if (limit) return `${name} hit its ${limit} limit${known ? `, resets ${resetPhrase(known, now, timeZone)}` : ""}`;
  return `${name} is out of usage${known ? ` until ${resetLabel(known, now, timeZone)}` : " for now"}`;
}

export function switchNotice(input: { to: string; from: string; rest?: Rest; now: number; timeZone?: string }): string {
  const { to, from, rest, now, timeZone } = input;
  if (rest?.kind === SETUP_STOP) return `Switched to ${to} — ${from} needs signing in again.`;
  return `Switched to ${to} — ${outOfUsage(from, rest, now, timeZone)}.`;
}

export function routedNotice(input: { to: string; from: string; rest?: Rest; why?: "signedOut" | "off" | "room" | "low"; now: number; timeZone?: string }): string {
  const { to, from, rest, now, timeZone } = input;
  if (input.why === "room") return `Running on ${to} — it has more usage left than ${from}, so work is spread across your accounts.`;
  if (input.why === "low") return `Running on ${to} — ${from} is nearly out of usage, so this moved before it could stop partway.`;
  if (input.why === "off") return `Running on ${to} — ${from} is turned off.`;
  if (input.why === "signedOut") return `Running on ${to} — ${from} isn't signed in.`;
  if (rest?.kind === SETUP_STOP && Date.parse(rest.until) > now) return `Running on ${to} — ${from} needs signing in again.`;
  if (rest && Date.parse(rest.until) > now) return `Running on ${to} — ${outOfUsage(from, rest, now, timeZone)}.`;
  return `Running on ${to} instead of ${from}.`;
}

export type LeftBecause =
  | { why: "off" | "signedOut" | "signIn" }
  | { why: "limit"; stay: string; state: "resting"; rest: Rest }
  | { why: "limit"; stay: string; state: "off" | "signedOut" | "gone" | "credits" | "low" | "other" };

export function homeNotice(input: { name: string; left?: LeftBecause; now: number; timeZone?: string }): string {
  const { name, left, now, timeZone } = input;
  if (!left) return `Running on ${name}, this dog's own account.`;
  if (left.why !== "limit") return left.why === "off" ? `Running on ${name} — it's turned on again.` : `Running on ${name} — it's signed in again.`;
  if (left.state === "resting") return `Running on ${name} — ${outOfUsage(left.stay, left.rest, now, timeZone)}.`;
  if (left.state === "off") return `Running on ${name} — ${left.stay} is turned off.`;
  if (left.state === "signedOut") return `Running on ${name} — ${left.stay} isn't signed in.`;
  if (left.state === "credits") return `Running on ${name} — ${left.stay}'s plan is used up.`;
  if (left.state === "low") return `Running on ${name} — ${left.stay} is nearly out of usage.`;
  return `Running on ${name}, this dog's own account.`;
}

export function creditsNotice(input: { name: string; kind?: string; until: string; now: number; timeZone?: string }): string {
  const { name, kind, until, now, timeZone } = input;
  const limit = kind ? LIMIT_NAMES.get(kind) : undefined;
  return `Using credits on ${name} — its ${limit ? `${limit} limit` : "plan"} is used up until ${resetLabel(until, now, timeZone)}.`;
}

export function carryOnNotice(name: string): string {
  return `Picking up where it stopped, on ${name}.`;
}

export function pastPlan(row: PlanProviderRow | undefined, now: number): { until: string; kind: string } | undefined {
  if (!row?.ok || !creditsSpendable(row.credits)) return undefined;
  const spent = [{ kind: "session", window: row.fiveHour }, { kind: "weekly", window: row.weekly }]
    .filter(({ window }) => window.available && window.usedPercent !== null && window.usedPercent >= USED_UP_PERCENT && window.resetsAt && Date.parse(window.resetsAt) > now)
    .sort((a, b) => Date.parse(b.window.resetsAt!) - Date.parse(a.window.resetsAt!))[0];
  return spent ? { until: new Date(Date.parse(spent.window.resetsAt!)).toISOString(), kind: spent.kind } : undefined;
}

function joined(first: string | undefined, second: string | undefined): string | undefined {
  return first && second ? `${first} ${second}` : first ?? second;
}

export interface BatteryDog {
  id?: string;
  preferred?: readonly ModelSelection[];
  pinned?: boolean;
}

export interface AccountBatteryOptions {
  config: () => AccountBatteryConfig | undefined;
  accounts?: () => readonly BatteryAccount[];
  preferred?: (threadId: string | undefined) => readonly ModelSelection[] | undefined;
  pinned?: (threadId: string) => boolean;
  owner?: (threadId: string) => string | undefined;
  file?: string;
  now?: () => number;
  planReset?: (instanceId: string, kind: string | undefined) => Promise<string | undefined>;
  usage?: PlanReading;
  usageAt?: (instanceId: string) => number | undefined;
  refreshUsage?: () => Promise<void>;
  onChange?: () => void;
}

export class AccountBattery {
  private state: BatteryState;
  readonly troubles: AccountTroubles;
  private readonly turns = new Map<string, BatteryTurn>();
  private readonly lastTurn = new Map<string, number>();
  private readonly now: () => number;
  private readonly options: AccountBatteryOptions;
  private shownOrder = "";
  private shownResting = "[]";
  private refreshing: Promise<void> | undefined;

  constructor(options: AccountBatteryOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
    this.troubles = new AccountTroubles(this.now);
    this.state = readState(options.file);
  }

  get enabled(): boolean {
    return batteryEnabled(this.options.config(), this.options.accounts?.() ?? []);
  }

  routes(threadId?: string): boolean {
    return this.enabled || Boolean(threadId && this.state.away[threadId]?.to);
  }

  preferredFor(threadId: string | undefined): readonly ModelSelection[] | undefined {
    return this.options.preferred?.(threadId);
  }

  route(selection: ModelSelection, accounts: readonly BatteryAccount[], threadId?: string, dog?: BatteryDog): ModelSelection {
    this.dropDisprovedRests();
    return decideAccount(this.choiceInput(selection, accounts, threadId, dog)).run;
  }

  nextWhenOut(selection: ModelSelection, accounts: readonly BatteryAccount[], threadId?: string, backups: readonly ModelSelection[] = this.preferredFor(threadId) ?? []): BatteryAccount | undefined {
    if (!this.enabled) return undefined;
    const input = this.choiceInput(selection, accounts, threadId);
    const now = this.now();
    const resting = { ...input.resting, [selection.instanceId]: { until: new Date(now + DEFAULT_REST_MS).toISOString(), since: new Date(now).toISOString(), estimated: true } };
    const choice = decideAccount({
      chosen: selection, accounts, keepGoing: true, resting, now,
      order: batterySequence({ config: this.options.config(), accounts, resting, now }),
      ...(input.usage ? { usage: input.usage } : {}), ...(input.preferred ? { preferred: input.preferred } : {}),
    });
    if (choice.kind !== "waiting" && choice.run.instanceId !== selection.instanceId) return accounts.find((account) => account.instanceId === choice.run.instanceId);
    const own = accounts.find((account) => account.instanceId === selection.instanceId);
    return backups.map((backup) => accounts.find((account) => account.instanceId === backup.instanceId))
      .find((account) => account && account.driverKind !== own?.driverKind && account.enabled && account.signedIn !== false &&
        !activeRest(account, undefined, accounts, resting, now));
  }

  decide(selection: ModelSelection, accounts: readonly BatteryAccount[], threadId?: string): AccountChoice {
    return decideAccount(this.choiceInput(selection, accounts, threadId));
  }

  waitingOnLimit(
    selection: ModelSelection,
    accounts: readonly BatteryAccount[],
    threadId?: string,
    dog?: BatteryDog,
    timeZone?: string,
  ): (ExhaustedWait & { notice: string }) | undefined {
    this.dropDisprovedRests();
    const input = this.choiceInput(selection, accounts, threadId, dog);
    const choice = decideAccount(input);
    const wait = waitingOnExhaustedAccount(choice, accounts, input.resting, input.now);
    if (!wait) return undefined;
    const label = wait.account.displayName || wait.account.instanceId;
    return { ...wait, notice: `${outOfUsage(label, wait.rest, input.now, timeZone)}.` };
  }

  private choiceInput(selection: ModelSelection, accounts: readonly BatteryAccount[], threadId: string | undefined, dog?: BatteryDog): AccountChoiceInput {
    const preferred = dog ? dog.preferred : this.preferredFor(threadId);
    const handPicked = threadId ? this.chosen(threadId, selection, accounts) : undefined;
    const resting = this.resting(accounts);
    const current = threadId ? this.state.away[threadId]?.on ?? this.state.ran[threadId]?.on : undefined;
    const pinned = dog ? dog.pinned === true : threadId ? this.options.pinned?.(threadId) === true : false;
    const stay = threadId ? this.stayOn(threadId, selection, accounts) : undefined;
    const pastPlan = threadId ? this.picksPastPlan(threadId, selection, accounts) : false;
    const personPicked = threadId
      ? [this.state.hand[threadId], this.state.hand[dog?.id ?? this.options.owner?.(threadId) ?? ""], this.state.away[threadId]?.to].filter((id) => id !== undefined)
      : [];
    const spread = threadId && this.enabled && this.options.config()?.auto === true && !handPicked ? threadId : undefined;
    const warm = spread !== undefined && this.now() - (this.lastTurn.get(spread) ?? Number.NEGATIVE_INFINITY) < SPREAD_WARM_MS;
    return {
      chosen: selection, accounts, keepGoing: this.enabled, resting, now: this.now(),
      order: batterySequence({ config: this.options.config(), accounts, resting, now: this.now() }),
      ...(this.options.usage ? { usage: this.options.usage } : {}), ...(current ? { current } : {}),
      ...(handPicked ? { handPicked } : {}), ...(preferred ? { preferred } : {}), ...(pinned ? { pinned } : {}),
      ...(stay ? { stay } : {}), ...(pastPlan ? { pastPlan } : {}), ...(spread ? { spread } : {}), ...(warm ? { warm } : {}),
      ...(personPicked.length ? { personPicked } : {}),
    };
  }

  private stayOn(threadId: string, selection: ModelSelection, accounts: readonly BatteryAccount[]): string | undefined {
    const away = this.state.away[threadId];
    if (!away?.on || away.from !== selection.instanceId || away.on === selection.instanceId) return undefined;
    const why = away.why ?? "limit";
    if (why === "limit") return away.on;
    if (why === "off") return undefined;
    return accounts.find((account) => account.instanceId === selection.instanceId)?.signedIn === true ? undefined : away.on;
  }

  private picksPastPlan(threadId: string, selection: ModelSelection, accounts: readonly BatteryAccount[]): boolean {
    const placed = this.state.placed[threadId];
    if (!placed?.picked || placed.on !== selection.instanceId || !(Date.parse(placed.picked) > this.now())) return false;
    const own = accounts.find((account) => account.instanceId === selection.instanceId);
    return Boolean(own) && !activeRest(own!, selection.model, accounts, this.state.resting, this.now());
  }

  private pastPlanUntil(instanceId: string): string | undefined {
    const accounts = this.options.accounts?.() ?? [];
    const account = accounts.find((candidate) => candidate.instanceId === instanceId);
    if (!account || activeRest(account, undefined, accounts, this.state.resting, this.now())) return undefined;
    return this.restOf(account, accounts)?.until;
  }

  choose(threadId: string, ranOut: string, to: string, pick: string): void {
    const away = this.state.away[threadId];
    this.state.away[threadId] = { from: away?.from ?? ranOut, at: new Date(this.now()).toISOString(), to, ranOut, pick, on: to, why: away?.why ?? "limit" };
    this.save();
  }

  chosen(threadId: string, selection: ModelSelection, accounts: readonly BatteryAccount[]): string | undefined {
    const away = this.state.away[threadId];
    if (!away?.to || !away.ranOut || (away.pick !== undefined && away.pick !== selection.instanceId)) return undefined;
    const ranOut = accounts.find((account) => account.instanceId === away.ranOut);
    if (!ranOut || !this.restOf(ranOut, accounts, selectionOnAccount(selection, ranOut, accounts, this.preferredFor(threadId)).model)) return undefined;
    return away.to;
  }

  markExhausted(instanceId: string, quota: Quota = {}, model?: string, about: AccountAbout = {}): Rest {
    const now = this.now();
    const reported = resetInstant(quota.resetsAt, now);
    const reset = reported && Date.parse(reported) > now ? reported : undefined;
    const kind = quota.kind && /^[a-z][a-z0-9_-]{0,39}$/i.test(quota.kind) ? quota.kind.toLowerCase() : undefined;
    const limited = quota.scope === "model" && model?.trim() ? modelFamily(model) : modelLimitName(kind, model);
    const reading = quotaReading(this.options.usage?.(instanceId), { kind, model: limited });
    const rest: Rest = {
      until: reset ?? new Date(now + DEFAULT_REST_MS).toISOString(),
      ...(kind ? { kind } : {}),
      ...(limited ? { model: limited } : {}),
      ...(reset ? {} : { estimated: true }),
      since: new Date(now).toISOString(),
      ...(reading ? { reading: reading.key } : {}),
      why: "usage",
    };
    const key = limited ? modelRestKey(instanceId, limited) : instanceId;
    this.state.resting[key] = rest;
    this.save();
    noteAccount("benched", instanceId, { cause: "usage-limit", restMinutes: restMinutes(rest, now), model: limited ?? null, limitKind: kind ?? null, estimated: !reset }, about);
    if (!reset && this.enabled && this.options.planReset) void this.refine(key, rest);
    return rest;
  }

  private async refine(key: string, rest: Rest): Promise<void> {
    try {
      const found = resetInstant(await this.options.planReset!(restOwner(key), rest.model ?? rest.kind), this.now());
      if (!found || this.state.resting[key] !== rest) return;
      const { estimated: _estimated, ...known } = rest;
      this.state.resting[key] = { ...known, until: found };
      this.save();
    } catch {}
  }

  noteTrouble(instanceId: string, kind: TroubleKind, threadId: string, detail?: string): AccountTrouble {
    const entry = this.troubles.note(instanceId, kind, threadId, detail);
    this.options.onChange?.();
    return entry;
  }

  recovered(instanceId: string, startedAt?: number, model?: string): boolean {
    if (this.troubles.clear(instanceId)) this.options.onChange?.();
    const keys = model === undefined ? [instanceId] : [instanceId, modelRestKey(instanceId, model)];
    const ended = keys.filter((key) => {
      const rest = this.state.resting[key];
      return rest !== undefined && (startedAt === undefined ? rest.estimated === true : startedAt >= Date.parse(rest.since));
    });
    if (!ended.length) return false;
    for (const key of ended) delete this.state.resting[key];
    this.save();
    noteAccount("recovered", instanceId, { rests: ended.length, model: model ?? null });
    return true;
  }

  limitResetUsed(instanceId: string, accounts: readonly BatteryAccount[]): string[] {
    const used = accounts.find((account) => account.instanceId === instanceId);
    const shared = used ? accounts.filter((other) => other.instanceId !== instanceId && sameLogin(used, other)).map((other) => other.instanceId) : [];
    const login = [instanceId, ...shared];
    const cleared = login.map((id) => this.troubles.clear(id, ["usage_limit"])).some(Boolean);
    const ended = Object.entries(this.state.resting)
      .filter(([key, rest]) => login.includes(restOwner(key)) && restWhy(rest) === "usage")
      .map(([key]) => key);
    for (const key of ended) delete this.state.resting[key];
    if (ended.length) {
      this.save();
      noteAccount("recovered", instanceId, { rests: ended.length, model: null });
    }
    if (cleared || ended.length) this.options.onChange?.();
    return login;
  }

  private forgetTold(instanceId: string): void {
    if (!this.state.toldSignedOut.includes(instanceId)) return;
    this.state.toldSignedOut = this.state.toldSignedOut.filter((id) => id !== instanceId);
    this.save();
  }

  forget(instanceId: string): void {
    this.forgetTold(instanceId);
    const rests = Object.keys(this.state.resting).filter((key) => restOwner(key) === instanceId);
    let changed = rests.length > 0;
    for (const key of rests) delete this.state.resting[key];
    for (const [threadId, placed] of Object.entries(this.state.placed)) {
      if (placed.on !== instanceId) continue;
      delete this.state.placed[threadId];
      changed = true;
    }
    for (const [threadId, ran] of Object.entries(this.state.ran)) {
      if (ran.on !== instanceId) continue;
      delete this.state.ran[threadId];
      changed = true;
    }
    for (const [threadId, told] of Object.entries(this.state.credited)) {
      if (told.on !== instanceId) continue;
      delete this.state.credited[threadId];
      changed = true;
    }
    for (const [threadId, away] of Object.entries(this.state.away)) {
      if (away.from === instanceId) delete this.state.away[threadId];
      else if (away.to === instanceId || away.ranOut === instanceId || away.on === instanceId) {
        this.state.away[threadId] = { from: away.from, at: away.at, ...(away.on && away.on !== instanceId ? { on: away.on } : {}) };
      } else continue;
      changed = true;
    }
    if (changed) this.save();
  }

  private dropDisprovedRests(): void {
    const disproved = readingsDisprove(this.state.resting, this.options.usage, this.options.usageAt, this.now());
    if (!disproved.length) return;
    for (const instanceId of disproved) delete this.state.resting[instanceId];
    this.save();
  }

  restOf(account: BatteryAccount, accounts: readonly BatteryAccount[], model?: string): (Rest & { sharedWith?: string }) | undefined {
    return activeRest(account, model, accounts, this.resting(accounts), this.now());
  }

  limitsOf(account: BatteryAccount, accounts: readonly BatteryAccount[]): Array<Rest & { sharedWith?: string }> {
    return accountRests(account, accounts, this.resting(accounts), this.now());
  }

  restingUntil(instanceId: string, accounts: readonly BatteryAccount[], model?: string): string | undefined {
    const account = accounts.find((candidate) => candidate.instanceId === instanceId);
    return account ? this.restOf(account, accounts, model)?.until : undefined;
  }

  private limitsKey(accounts: readonly BatteryAccount[]): string {
    return JSON.stringify(accounts.filter((account) => account.eligible)
      .flatMap((account) => [
        ...this.limitsOf(account, accounts).map((rest) => [account.instanceId, rest.model ?? "", rest.until]),
        ...account.enabled && account.signedIn === false ? [[account.instanceId, "", "signedOut"]] : [],
      ]).sort());
  }

  private resting(accounts: readonly BatteryAccount[]): Record<string, Rest> {
    return withReadings(this.state.resting, accounts, this.options.usage, this.now());
  }

  readyAt(selection: ModelSelection, accounts: readonly BatteryAccount[], threadId?: string): string | undefined {
    this.dropDisprovedRests();
    return choiceReadyAt(this.choiceInput(selection, accounts, threadId));
  }

  status(accounts: readonly BatteryAccount[], selectionOf?: (threadId: string) => ModelSelection | undefined, running: Iterable<readonly [string, Ran & { picked?: PickedModel }]> = []): BatteryStatus {
    const config = this.options.config();
    const resting: BatteryStatus["resting"] = {};
    const modelResting: BatteryStatus["modelResting"] = {};
    for (const account of accounts) {
      if (!account.eligible) continue;
      const rest = this.restOf(account, accounts);
      if (account.enabled && account.signedIn === false) resting[account.instanceId] = signingInRest(rest, this.now());
      else if (rest) resting[account.instanceId] = { ...rest, why: restWhy(rest) };
      const models = modelRestsShown(this.limitsOf(account, accounts));
      if (models.length) modelResting[account.instanceId] = models;
    }
    const routed: BatteryStatus["routed"] = {};
    const fromNextMessage: BatteryStatus["fromNextMessage"] = {};
    const ranModel: BatteryStatus["ranModel"] = {};
    if (selectionOf) {
      const ran = new Map<string, Ran & { picked?: PickedModel }>(Object.entries(this.state.ran)
        .filter(([threadId, last]) => !this.pickedSince(threadId, last.at))
        .map(([threadId, last]) => [threadId, { on: last.on, model: last.model, picked: last.picked }]));
      const working = new Set<string>();
      for (const [threadId, now] of running) {
        ran.set(threadId, now);
        working.add(threadId);
      }
      for (const [threadId, last] of ran) {
        const chosen = selectionOf(threadId);
        if (!chosen) continue;
        const stale = !last.picked || !samePick(last.picked, chosen);
        if (!stale && last.on === chosen.instanceId && !sameModelId(last.model, chosen.model)) ranModel[threadId] = last.model;
        const input = this.choiceInput(chosen, accounts, threadId);
        const choice = decideAccount(input);
        const shown = shownRoute(choice, chosen, working.has(threadId) ? last : idleOn(input, choice, last));
        if (!shown) continue;
        const { next, ...route } = shown;
        (next ? fromNextMessage : routed)[threadId] = stale && !sameModelId(route.model, chosen.model) ? { ...route, model: "" } : route;
      }
    }
    const order = effectiveOrder({ config, accounts, resting: this.resting(accounts), now: this.now(), usage: this.options.usage });
    const sequence = batterySequence({ config, accounts, resting: this.resting(accounts), now: this.now(), usage: this.options.usage });
    this.shownOrder = JSON.stringify({ order, sequence });
    this.shownResting = this.limitsKey(accounts);
    return { enabled: batteryEnabled(config, accounts), auto: config?.auto === true, order,
      sequence, resting, modelResting, routed, fromNextMessage, ranModel, troubles: this.troubles.shown(), ...(config?.googleKeys && Object.keys(config.googleKeys).length ? { googleKeys: config.googleKeys } : {}) };
  }

  noteReadings(accounts: readonly BatteryAccount[]): void {
    this.dropDisprovedRests();
    const config = this.options.config();
    const resting = this.limitsKey(accounts);
    if (resting !== this.shownResting) {
      this.shownResting = resting;
      this.options.onChange?.();
      return;
    }
    if (!batteryEnabled(config, accounts) || !config?.auto) return;
    const order = effectiveOrder({ config, accounts, resting: this.resting(accounts), now: this.now(), usage: this.options.usage });
    const sequence = batterySequence({ config, accounts, resting: this.resting(accounts), now: this.now(), usage: this.options.usage });
    if (JSON.stringify({ order, sequence }) !== this.shownOrder) this.options.onChange?.();
  }

  trackTurn(threadId: string, turn: BatteryTurn): void {
    this.turns.delete(threadId);
    this.turns.set(threadId, turn);
    if (this.turns.size > MAX_TURNS) this.turns.delete(this.turns.keys().next().value!);
    this.lastTurn.delete(threadId);
    this.lastTurn.set(threadId, this.now());
    if (this.lastTurn.size > MAX_TURNS) this.lastTurn.delete(this.lastTurn.keys().next().value!);
  }

  pendingThreads(): string[] {
    return [...this.turns].filter(([, turn]) => turn.pending).map(([threadId]) => threadId);
  }

  pending(threadId: string, generation: string | undefined): boolean {
    return this.keptTurn(threadId, generation)?.pending === true;
  }

  pauseTurn(threadId: string, generation: string | undefined): boolean {
    const turn = this.keptTurn(threadId, generation);
    if (!turn?.rerun || !this.enabled) return false;
    turn.pending = true;
    return true;
  }

  nextAccount(input: {
    threadId: string;
    generation: string | undefined;
    stopReason: string | null | undefined;
    ranOn: string | undefined;
    selection: ModelSelection | undefined;
    accounts: readonly BatteryAccount[];
    why?: BenchWhy;
  }): BatteryRerun | null {
    const setup = input.stopReason === SETUP_STOP;
    if ((input.stopReason !== "usage_limit" && !setup) || !input.selection) return null;
    const turn = this.turns.get(input.threadId);
    const from = input.accounts.find((account) => account.instanceId === (input.ranOn ?? turn?.instanceId));
    const preferred = this.preferredFor(input.threadId);
    const about = { threadId: input.threadId, ...input.why };
    if (from && setup) this.needsSetup(from.instanceId, about);
    else if (from) this.ranOut(from, input.accounts, selectionOnAccount(input.selection, from, input.accounts, preferred).model, about);
    if (!turn?.rerun || turn.generation !== input.generation) return null;
    const choice = this.decide(input.selection, input.accounts, input.threadId);
    const to = choice.kind === "waiting" ? undefined : input.accounts.find((account) => account.instanceId === choice.run.instanceId);
    if (!from || !to || to.instanceId === from.instanceId) return null;
    return { turn, from, to, rest: this.restOf(from, input.accounts, input.selection.model), reason: setup ? SETUP_STOP : "usage_limit" };
  }

  signedInAgain(instanceId: string, via = "unknown"): boolean {
    this.forgetTold(instanceId);
    if (this.state.resting[instanceId]?.kind !== SETUP_STOP) return false;
    delete this.state.resting[instanceId];
    this.save();
    noteAccount("signed-in-again", instanceId, { via });
    return true;
  }

  needsSetup(instanceId: string, why: BenchWhy = {}): Rest {
    const { cause, errorClass, ...about } = why;
    const existing = this.state.resting[instanceId];
    const already = existing?.kind === SETUP_STOP && Date.parse(existing.until) > this.now();
    noteAccount("needs-setup", instanceId, { cause: cause ?? null, errorClass: errorClass ?? null, alreadyBenched: already }, about);
    if (already && existing) return existing;
    const now = this.now();
    const rest: Rest = { until: new Date(now + SETUP_REST_MS).toISOString(), kind: SETUP_STOP, since: new Date(now).toISOString(), why: "signInFailed" };
    this.state.resting[instanceId] = rest;
    this.save();
    noteAccount("benched", instanceId, { cause: cause ?? null, restMinutes: restMinutes(rest, now), errorClass: errorClass ?? null }, about);
    return rest;
  }

  ranOut(account: BatteryAccount, accounts: readonly BatteryAccount[], model: string, about: AccountAbout = {}): void {
    if (this.restOf(account, accounts, model)) return;
    this.markExhausted(account.instanceId, {}, undefined, { threadId: about.threadId, botId: about.botId });
    void this.freshenUsage(accounts);
  }

  async freshenUsage(accounts: readonly BatteryAccount[]): Promise<void> {
    const refresh = this.options.refreshUsage;
    if (!refresh || !this.enabled) return;
    const now = this.now();
    const stale = accounts.some((account) => account.eligible && account.enabled && account.signedIn !== false &&
      !this.restOf(account, accounts) && !((this.options.usageAt?.(account.instanceId) ?? Number.NEGATIVE_INFINITY) > now - USAGE_FRESH_MS));
    if (!stale) return;
    this.refreshing ??= refresh().catch(() => undefined).finally(() => { this.refreshing = undefined; });
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([this.refreshing, new Promise<void>((resolve) => { timer = setTimeout(resolve, USAGE_REFRESH_WAIT_MS); })]);
    clearTimeout(timer);
  }

  takeTurn(threadId: string, generation: string | undefined): BatteryTurn | undefined {
    const turn = this.keptTurn(threadId, generation);
    if (turn) this.turns.delete(threadId);
    return turn;
  }

  keptTurn(threadId: string, generation: string | undefined): BatteryTurn | undefined {
    const turn = this.turns.get(threadId);
    return turn && turn.generation === generation ? turn : undefined;
  }

  noteSwitch(threadId: string, from: string, to: string, why: Blocked = "limit"): void {
    noteAccount("switched", from, { fromAccount: from, toAccount: to, why }, { threadId });
    const away = this.state.away[threadId];
    if (away?.from === to) delete this.state.away[threadId];
    else this.state.away[threadId] = away ? { ...away, on: to } : { from, at: new Date(this.now()).toISOString(), on: to, why };
    this.save();
  }

  arrive(threadId: string, selection: ModelSelection, ranOn: string, accounts: readonly BatteryAccount[], heard = true): string | undefined {
    const find = (instanceId: string) => accounts.find((account) => account.instanceId === instanceId);
    const name = (instanceId: string) => find(instanceId)?.displayName || instanceId;
    const away = this.state.away[threadId];
    const stillOut = this.state.toldSignedOut.filter((id) => {
      const account = find(id);
      return account !== undefined && account.signedIn !== true;
    });
    if (stillOut.length !== this.state.toldSignedOut.length) {
      this.state.toldSignedOut = stillOut;
      this.save();
    }
    this.place(threadId, ranOn === selection.instanceId ? ranOn : undefined, selection.instanceId);
    const paying = this.payingNotice(threadId, ranOn, name(ranOn));
    if (ranOn === selection.instanceId) {
      if (away?.from === ranOn && this.takeBack(threadId, ranOn)) {
        return joined(homeNotice({ name: name(ranOn), left: this.leftBecause(away, selection, accounts), now: this.now() }), paying);
      }
      if (away?.on !== undefined) {
        const { on: _on, ...kept } = away;
        this.state.away[threadId] = kept;
        this.save();
      }
      return paying;
    }
    if (away?.on === ranOn) return paying;
    const from = find(selection.instanceId);
    const rest = from ? this.restOf(from, accounts, selection.model) : undefined;
    const spreading = !rest ? this.decide(selection, accounts, threadId) : undefined;
    const roomier = spreading?.kind === "spreading" ? (spreading.early ? "low" as const : "room" as const) : undefined;
    const why: Blocked = from && !from.enabled ? "off" : from?.signedIn === false ? "signedOut" : rest?.kind === SETUP_STOP ? "signIn" : "limit";
    this.state.away[threadId] = away?.from === selection.instanceId
      ? { ...away, on: ranOn, why: away.why ?? why }
      : { from: selection.instanceId, at: new Date(this.now()).toISOString(), on: ranOn, why };
    if (why === "signedOut") {
      if (this.state.toldSignedOut.includes(selection.instanceId)) {
        this.save();
        return paying;
      }
      if (heard) this.state.toldSignedOut.push(selection.instanceId);
    }
    this.save();
    const engines = rest && Date.parse(rest.until) > this.now() && recharges(from, rest) ? crossEngineNotice(from, find(ranOn), "Running") : undefined;
    return joined(engines ?? routedNotice({
      to: name(ranOn), from: name(selection.instanceId), rest,
      why: from && !from.enabled ? "off" : from?.signedIn === false ? "signedOut" : roomier, now: this.now(),
    }), paying);
  }

  private leftBecause(away: { on?: string; why?: Blocked }, selection: ModelSelection, accounts: readonly BatteryAccount[]): LeftBecause | undefined {
    const why = away.why ?? "limit";
    if (why !== "limit") return { why };
    const stay = away.on ? accounts.find((account) => account.instanceId === away.on) : undefined;
    const stayName = stay?.displayName || away.on;
    if (!stay || !stayName) return stayName ? { why, stay: stayName, state: "gone" } : undefined;
    const rest = this.restOf(stay, accounts, selection.model);
    if (rest) return { why, stay: stayName, state: "resting", rest };
    if (!stay.enabled) return { why, stay: stayName, state: "off" };
    if (stay.signedIn === false) return { why, stay: stayName, state: "signedOut" };
    const row = this.options.usage?.(stay.instanceId);
    if (paysPastPlan(row, this.now())) return { why, stay: stayName, state: "credits" };
    const left = percentLeft(row, this.now());
    if (left !== undefined && left <= NEARLY_EMPTY_PERCENT) return { why, stay: stayName, state: "low" };
    return { why, stay: stayName, state: "other" };
  }

  private payingNotice(threadId: string, ranOn: string, name: string): string | undefined {
    const now = this.now();
    const row = this.options.usage?.(ranOn);
    const spent = pastPlan(row, now);
    const told = this.state.credited[threadId];
    if (!spent) {
      if (told && (!(Date.parse(told.until) > now) || (told.on === ranOn && row?.ok === true))) {
        delete this.state.credited[threadId];
        this.persist();
      }
      return undefined;
    }
    if (told?.on === ranOn && told.until === spent.until) return undefined;
    this.state.credited[threadId] = { on: ranOn, until: spent.until };
    this.persist();
    return creditsNotice({ name, kind: spent.kind, until: spent.until, now });
  }

  private place(threadId: string, on: string | undefined, from: string, picked?: string): void {
    const placed = this.state.placed[threadId];
    if (placed?.on === on && placed?.from === from && (!picked || placed.picked === picked)) return;
    const kept = picked ?? (placed?.on === on ? placed?.picked : undefined);
    if (on === undefined) delete this.state.placed[threadId];
    else this.state.placed[threadId] = { on, at: new Date(this.now()).toISOString(), from, ...(kept ? { picked: kept } : {}) };
    const all = Object.entries(this.state.placed);
    if (all.length > MAX_PLACED) {
      all.sort((a, b) => a[1].at.localeCompare(b[1].at));
      for (const [oldest] of all.slice(0, all.length - MAX_PLACED)) delete this.state.placed[oldest];
    }
    this.persist();
  }

  noteRan(threadId: string, on: string, model: string, picked: PickedModel): void {
    const last = this.state.ran[threadId];
    if (last?.on === on && last.model === model && last.picked && samePick(last.picked, picked) && !this.pickedSince(threadId, last.at)) return;
    this.state.ran[threadId] = { on, model, at: new Date(this.now()).toISOString(), picked: { instanceId: picked.instanceId, model: picked.model } };
    const all = Object.entries(this.state.ran);
    if (all.length > MAX_RAN) {
      all.sort((a, b) => a[1].at.localeCompare(b[1].at));
      for (const [oldest] of all.slice(0, all.length - MAX_RAN)) delete this.state.ran[oldest];
    }
    this.save();
  }

  release(threadId: string): void {
    if (!this.state.away[threadId] && !this.state.placed[threadId] && !this.state.credited[threadId]) return;
    delete this.state.away[threadId];
    delete this.state.placed[threadId];
    delete this.state.credited[threadId];
    this.save();
  }

  pin(threadId: string, instanceId: string): void {
    delete this.state.away[threadId];
    this.state.chose[threadId] = new Date(this.now()).toISOString();
    const chosen = Object.entries(this.state.chose);
    if (chosen.length > MAX_RAN) {
      chosen.sort((a, b) => a[1].localeCompare(b[1]));
      for (const [oldest] of chosen.slice(0, chosen.length - MAX_RAN)) delete this.state.chose[oldest];
    }
    this.place(threadId, instanceId, instanceId, this.pastPlanUntil(instanceId));
    this.save();
  }

  notePick(keys: readonly string[], instanceId: string): void {
    for (const key of keys) {
      delete this.state.hand[key];
      this.state.hand[key] = instanceId;
    }
    const held = Object.keys(this.state.hand);
    for (const key of held.slice(0, Math.max(0, held.length - MAX_PLACED))) delete this.state.hand[key];
    this.save();
  }

  private pickedSince(threadId: string, at: string): boolean {
    const picked = this.state.chose[threadId];
    return picked !== undefined && picked >= at;
  }

  takeBack(threadId: string, instanceId: string): boolean {
    if (this.state.away[threadId]?.from !== instanceId) return false;
    delete this.state.away[threadId];
    this.save();
    return true;
  }

  private save(): void {
    const now = this.now();
    for (const [id, rest] of Object.entries(this.state.resting)) {
      if (!(Date.parse(rest.until) > now)) delete this.state.resting[id];
    }
    const away = Object.entries(this.state.away);
    if (away.length > MAX_AWAY) {
      away.sort((a, b) => a[1].at.localeCompare(b[1].at));
      for (const [threadId] of away.slice(0, away.length - MAX_AWAY)) delete this.state.away[threadId];
    }
    this.persist();
    this.options.onChange?.();
  }

  private persist(): void {
    if (!this.options.file) return;
    try {
      writeFileAtomic(this.options.file, JSON.stringify(this.state), { mode: 0o600, durable: false });
    } catch (error) {
      console.warn(`token battery: could not save ${this.options.file}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

function restMinutes(rest: Rest, now: number): number {
  return Math.max(0, Math.round((Date.parse(rest.until) - now) / 60_000));
}
