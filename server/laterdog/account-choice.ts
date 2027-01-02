import type { ModelSelection, WireAccountRoute } from "../../shared/wire.ts";
import type { PlanProviderRow } from "../plan-usage.ts";
import { creditsSpendable } from "../../shared/spendable-credits.ts";
import { activeRest, percentLeft, selectionOnAccount, type BatteryAccount, type Rest } from "./account-battery.ts";
import { NEARLY_EMPTY_PERCENT, SPREAD_GAP_PERCENT, spreadPick } from "./account-spread.ts";

export type Blocked = "limit" | "signIn" | "signedOut" | "off";

export interface AccountChoiceInput {
  chosen: ModelSelection;
  accounts: readonly BatteryAccount[];
  keepGoing: boolean;
  resting: Readonly<Record<string, Rest>>;
  usage?: (instanceId: string) => PlanProviderRow | undefined;
  now: number;
  order?: readonly string[];
  current?: string;
  handPicked?: string;
  preferred?: readonly ModelSelection[];
  pinned?: boolean;
  stay?: string;
  pastPlan?: boolean;
  personPicked?: readonly string[];
  spread?: string;
  warm?: boolean;
}

export type AccountChoice =
  | { kind: "chosen"; run: ModelSelection }
  | { kind: "staying"; run: ModelSelection; chosen: string }
  | { kind: "spreading"; run: ModelSelection; chosen: string; early?: true }
  | { kind: "covering"; run: ModelSelection; chosen: string; blocked: Blocked; until?: string; byHand?: true }
  | { kind: "waiting"; run: ModelSelection; chosen: string; blocked: Blocked; until?: string };

export interface Room {
  left?: number;
  credits: boolean;
}

export function roomOf(row: PlanProviderRow | undefined, now: number): Room {
  const credits = Boolean(row?.ok && creditsSpendable(row.credits));
  const left = percentLeft(row, now);
  return left === undefined ? { credits } : { left, credits };
}

export type RoomRank = 0 | 1 | 2 | 3;

const PLAN_ROOM: RoomRank = 0;
const CREDITS_ONLY: RoomRank = 2;
const NEARLY_EMPTY: RoomRank = 3;

export function roomRank(room: Room): RoomRank {
  if (room.left === undefined) return 1;
  if (room.left > NEARLY_EMPTY_PERCENT) return PLAN_ROOM;
  return room.credits ? CREDITS_ONLY : NEARLY_EMPTY;
}

export function keepsCover(current: RoomRank, best: RoomRank): boolean {
  if (current === NEARLY_EMPTY) return best === NEARLY_EMPTY;
  if (current === CREDITS_ONLY) return best !== PLAN_ROOM;
  return true;
}

function blockedBy(account: BatteryAccount, rest: Rest | undefined): Blocked | undefined {
  if (!account.enabled) return "off";
  if (account.signedIn === false) return "signedOut";
  if (rest) return rest.kind === "setup" ? "signIn" : "limit";
  return undefined;
}

function offers(account: BatteryAccount, own: BatteryAccount, model: string): boolean {
  return !own.models.includes(model) || account.models.includes(model);
}

function canCover(account: BatteryAccount, own: BatteryAccount, model: string): boolean {
  return account !== own && account.eligible && account.enabled && account.signedIn === true &&
    (account.driverKind !== own.driverKind ? Boolean(account.defaultModel || account.models.length) : offers(account, own, model));
}

function mayComeBack(account: BatteryAccount, own: BatteryAccount, model: string): boolean {
  return account !== own && account.eligible && account.enabled && account.signedIn !== false && offers(account, own, model);
}

function handAccount(input: AccountChoiceInput, own: BatteryAccount): BatteryAccount | undefined {
  const hand = input.handPicked ? input.accounts.find((account) => account.instanceId === input.handPicked) : undefined;
  return hand && canCover(hand, own, input.chosen.model) ? hand : undefined;
}

export function sameEngineCovers(input: AccountChoiceInput): BatteryAccount[] {
  const { chosen, accounts, now } = input;
  const own = accounts.find((account) => account.instanceId === chosen.instanceId);
  if (!own) return [];
  return accounts.filter((account) => account.driverKind === own.driverKind && canCover(account, own, chosen.model) &&
    !activeRest(account, chosen.model, accounts, input.resting, now));
}

export function otherEngineCovers(input: AccountChoiceInput): BatteryAccount[] {
  const { chosen, accounts, now } = input;
  const own = accounts.find((account) => account.instanceId === chosen.instanceId);
  if (!own) return [];
  return accounts.filter((account) => account.driverKind !== own.driverKind && canCover(account, own, chosen.model) &&
    !activeRest(account, selectionOnAccount(chosen, account, accounts, input.preferred).model, accounts, input.resting, now));
}

export function paysPastPlan(row: PlanProviderRow | undefined, now: number): boolean {
  return roomRank(roomOf(row, now)) === CREDITS_ONLY;
}

function staysOn(input: AccountChoiceInput, own: BatteryAccount): ModelSelection | undefined {
  const stay = input.stay ? input.accounts.find((account) => account.instanceId === input.stay) : undefined;
  if (!stay || stay === own || stay.driverKind !== own.driverKind || !stay.eligible || !stay.enabled || stay.signedIn === false) return undefined;
  if (!offers(stay, own, input.chosen.model) || activeRest(stay, input.chosen.model, input.accounts, input.resting, input.now)) return undefined;
  const room = roomRank(roomOf(input.usage?.(stay.instanceId), input.now));
  if (room === CREDITS_ONLY) return undefined;
  if (room === NEARLY_EMPTY && roomRank(roomOf(input.usage?.(own.instanceId), input.now)) < NEARLY_EMPTY) return undefined;
  return { ...input.chosen, instanceId: stay.instanceId };
}

function spreadsTo(input: AccountChoiceInput, own: BatteryAccount): BatteryAccount | undefined {
  if (!input.spread || input.warm || input.pinned || input.pastPlan || input.personPicked?.includes(own.instanceId)) return undefined;
  const left = (account: BatteryAccount) => {
    const room = roomOf(input.usage?.(account.instanceId), input.now);
    return roomRank(room) === PLAN_ROOM ? room.left : undefined;
  };
  if (roomOf(input.usage?.(own.instanceId), input.now).left === undefined) return undefined;
  const pool = [own, ...sameEngineCovers(input)].filter((account) => left(account) !== undefined);
  const pick = spreadPick(input.spread, pool.map((account) => ({ id: account.instanceId, left: left(account)! })));
  const target = pool.find((account) => account.instanceId === pick);
  if (!target) return undefined;
  const kept = pool.find((account) => account.instanceId === input.current) ?? pool.find((account) => account === own);
  const settled = kept && (kept === target || left(target)! - left(kept)! < SPREAD_GAP_PERCENT) ? kept : target;
  return settled === own ? undefined : settled;
}

function leavesBeforeEmpty(input: AccountChoiceInput, seat: string): BatteryAccount | undefined {
  if (!input.keepGoing || input.pinned || input.pastPlan || input.personPicked?.includes(seat)) return undefined;
  const rank = (instanceId: string) => roomRank(roomOf(input.usage?.(instanceId), input.now));
  if (rank(seat) !== NEARLY_EMPTY) return undefined;
  const ranked = rankByRoom(sameEngineCovers(input).filter((account) => rank(account.instanceId) === PLAN_ROOM), input);
  return ranked.find((account) => account.instanceId === input.current) ?? ranked[0];
}

export function rankByRoom(candidates: readonly BatteryAccount[], input: Pick<AccountChoiceInput, "usage" | "now" | "order">): BatteryAccount[] {
  const order = input.order ?? [];
  const position = (id: string) => { const at = order.indexOf(id); return at === -1 ? order.length : at; };
  const scored = candidates.map((account, index) => {
    const room = roomOf(input.usage?.(account.instanceId), input.now);
    return { account, rank: roomRank(room), left: room.left ?? 0, position: position(account.instanceId), index };
  });
  return scored.sort((a, b) => a.rank - b.rank || b.left - a.left || a.position - b.position || a.index - b.index)
    .map(({ account }) => account);
}

export function decideAccount(input: AccountChoiceInput): AccountChoice {
  const { chosen, accounts, now } = input;
  const own = accounts.find((account) => account.instanceId === chosen.instanceId);
  if (!own?.eligible) return { kind: "chosen", run: chosen };
  const rest = input.pastPlan ? undefined : activeRest(own, chosen.model, accounts, input.resting, now);
  const blocked = blockedBy(own, rest);
  if (!blocked) {
    const stay = staysOn(input, own);
    const spread = stay ? undefined : spreadsTo(input, own);
    if (spread) return { kind: "spreading", run: { ...chosen, instanceId: spread.instanceId }, chosen: own.instanceId };
    const early = leavesBeforeEmpty(input, stay?.instanceId ?? own.instanceId);
    if (early) return { kind: "spreading", run: { ...chosen, instanceId: early.instanceId }, chosen: own.instanceId, early: true };
    return stay ? { kind: "staying", run: stay, chosen: own.instanceId } : { kind: "chosen", run: chosen };
  }
  const until = rest && Date.parse(rest.until) > now ? { until: rest.until } : {};
  const hand = handAccount(input, own);
  const handRun = hand ? selectionOnAccount(chosen, hand, accounts, input.preferred) : undefined;
  if (hand && handRun && !activeRest(hand, handRun.model, accounts, input.resting, now)) {
    return { kind: "covering", run: handRun, chosen: own.instanceId, blocked, ...until, byHand: true };
  }
  const waiting: AccountChoice = { kind: "waiting", run: chosen, chosen: own.instanceId, blocked, ...until };
  if (!input.keepGoing) return waiting;
  const usage = (account: BatteryAccount) => roomRank(roomOf(input.usage?.(account.instanceId), now));
  const onPlan = (account: BatteryAccount) => usage(account) !== CREDITS_ONLY;
  const steady = (ranked: BatteryAccount[]) => {
    const current = ranked.find((account) => account.instanceId === input.current);
    return current && keepsCover(usage(current), usage(ranked[0]!)) ? current : ranked[0]!;
  };
  const ranked = rankByRoom(sameEngineCovers(input).filter(onPlan), input);
  if (ranked.length) return { kind: "covering", run: { ...chosen, instanceId: steady(ranked).instanceId }, chosen: own.instanceId, blocked, ...until };
  if (blocked !== "off" || input.pinned) return waiting;
  if (accounts.some((account) => account.driverKind === own.driverKind && mayComeBack(account, own, chosen.model))) return waiting;
  const across = rankByRoom(otherEngineCovers(input).filter(onPlan), input);
  if (!across.length) return waiting;
  return { kind: "covering", run: selectionOnAccount(chosen, steady(across), accounts, input.preferred), chosen: own.instanceId, blocked, ...until };
}

export function choiceReadyAt(input: AccountChoiceInput): string | undefined {
  const { chosen, accounts, now } = input;
  const own = accounts.find((account) => account.instanceId === chosen.instanceId);
  if (!own || (own.eligible && decideAccount(input).kind !== "waiting")) return undefined;
  const hand = own.eligible ? handAccount(input, own) : undefined;
  const others = own.eligible && input.keepGoing ? accounts.filter((account) => account.driverKind === own.driverKind && canCover(account, own, chosen.model)) : [];
  let soonest = Infinity;
  for (const account of new Set([own, ...(hand ? [hand] : []), ...others])) {
    const model = account === hand ? selectionOnAccount(chosen, hand, accounts, input.preferred).model : chosen.model;
    const rest = activeRest(account, model, accounts, input.resting, now);
    const until = rest ? Date.parse(rest.until) : account === own || account === hand ? undefined : planBackAt(input.usage?.(account.instanceId), now);
    if (until === undefined) return undefined;
    soonest = Math.min(soonest, until);
  }
  return new Date(soonest).toISOString();
}

function planBackAt(row: PlanProviderRow | undefined, now: number): number | undefined {
  if (!paysPastPlan(row, now)) return undefined;
  const resets = [row!.fiveHour, row!.weekly].filter((window) => window.available && window.usedPercent !== null && window.resetsAt &&
    100 - window.usedPercent <= NEARLY_EMPTY_PERCENT).map((window) => Date.parse(window.resetsAt!)).filter((at) => at > now);
  return resets.length ? Math.max(...resets) : undefined;
}

export interface Ran {
  on: string;
  model: string;
}

export type ShownRoute = WireAccountRoute & { next?: true };

export function idleOn(input: AccountChoiceInput, choice: AccountChoice, ran: Ran): Ran {
  if (choice.run.instanceId === ran.on) return ran;
  const account = input.accounts.find((item) => item.instanceId === ran.on);
  const spent = !account || blockedBy(account, activeRest(account, ran.model, input.accounts, input.resting, input.now)) !== undefined;
  const goesBack = choice.kind !== "waiting" && choice.run.instanceId === input.chosen.instanceId;
  return goesBack && !spent ? ran : { on: choice.run.instanceId, model: choice.run.model };
}

export function shownRoute(choice: AccountChoice, chosen: ModelSelection, ran: Ran | undefined): ShownRoute | undefined {
  if (!ran || ran.on === chosen.instanceId) return undefined;
  const next = choice.kind !== "waiting" && choice.run.instanceId === chosen.instanceId;
  return { from: chosen.instanceId, on: ran.on, model: ran.model, ...(next ? { next: true as const } : {}) };
}

export interface ExhaustedWait {
  account: BatteryAccount;
  until: string;
  rest: Rest;
}

export function waitingOnExhaustedAccount(
  choice: AccountChoice,
  accounts: readonly BatteryAccount[],
  resting: Readonly<Record<string, Rest>>,
  now: number,
): ExhaustedWait | undefined {
  if (choice.kind !== "waiting" || choice.blocked !== "limit" || !choice.until || !(Date.parse(choice.until) > now)) return undefined;
  const account = accounts.find((candidate) => candidate.instanceId === choice.chosen);
  if (!account) return undefined;
  const rest = activeRest(account, choice.run.model, accounts, resting, now);
  if (!rest || rest.kind === "setup" || !(Date.parse(rest.until) > now)) return undefined;
  return { account, until: rest.until, rest };
}
