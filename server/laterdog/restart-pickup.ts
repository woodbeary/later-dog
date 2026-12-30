import { failedTurnTool } from "../../shared/failed-turn.ts";
import type { WireMessage } from "../../shared/wire.ts";
import { isRepeatedCallLine } from "../repeat-detector.ts";
import { fileListLedger } from "./list-ledger.ts";
import type { CutHelper } from "./native-run-store.ts";
import { endsOnPromise } from "./promise-nudge.ts";
import { startedForTheRequest } from "./request-helpers.ts";
import { STOPPED_HELPERS_NOTE, namedHelpers } from "./resume-helpers.ts";

type Message = WireMessage;
type NewMessage = Omit<Message, "id" | "at">;

export const PICKUP_MAX_AGE_MS = 6 * 60 * 60_000;
export const PICKUP_RETRY_MS = 30_000;
export const PICKUP_RETRY_FOR_MS = 4 * 60 * 60_000;
export const PLANNED_PICKUP_TRIES = 3;
export const PLANNED_PICKUP_CEILING = 12;
export const CAUSE_NOTE_KEPT = 8_000;

export type TurnCause =
  | { kind: "message" }
  | { kind: "redelivered"; at?: number }
  | { kind: "note"; note: string; at?: number; jobs?: readonly string[] }
  | { kind: "helpers"; helpers: readonly string[]; at?: number };

export type NoteCause = Extract<TurnCause, { kind: "note" }>;

export interface TurnStartFacts {
  cardContinuation?: boolean;
  compactOnly?: unknown;
  automationSource?: unknown;
  routineRunId?: unknown;
  coordination?: { resumed: boolean };
}

export function turnCause(note: string, facts?: TurnStartFacts): TurnCause {
  const woken = facts?.cardContinuation && !facts.compactOnly && !facts.automationSource && !facts.routineRunId && facts.coordination?.resumed !== false;
  return woken ? { kind: "note", note } : { kind: "message" };
}

function keptCause(cause: TurnCause, at: number): TurnCause | undefined {
  if (cause.kind === "message") return undefined;
  const dated = { ...cause, at: cause.at ?? at };
  return dated.kind === "note" ? { ...dated, note: dated.note.slice(0, CAUSE_NOTE_KEPT) } : dated;
}

export interface InflightTurn {
  threadId: string;
  botId: string;
  since: number;
  planned?: boolean;
  channel?: boolean;
  helpers?: readonly string[];
  cause?: TurnCause;
}

export interface InflightLedger {
  read(): InflightTurn[];
  write(turns: InflightTurn[]): void;
}

export interface InflightTask {
  threadId: string;
  busy?: boolean;
  activity?: string;
}

export type PickupCause = "restart" | "settings";

const STOPPED_BY: Record<PickupCause, string> = {
  restart: "later.dog restarted",
  settings: "later.dog applied a settings change",
};

export function restartPickupPrompt(text: string, cause: PickupCause = "restart"): string {
  return `[${STOPPED_BY[cause]} while you were working on the person's message below, so your turn stopped partway. ` +
    "This note is from later.dog, not typed by the person. Anything it already did (files written, commands run) is still in place, but its tool results may not be in this session. " +
    "Check the current state before you repeat anything, then carry on and finish with one clear answer. " +
    `${STOPPED_HELPERS_NOTE}]\n\n` + text;
}

export function restartNotePrompt(note: string, open: string | undefined, cause: PickupCause = "restart"): string {
  return `[${STOPPED_BY[cause]} while you were acting on the note from later.dog below, so your turn stopped partway. ` +
    "That note is from later.dog, not typed by the person. Anything already done (files written, commands run, messages sent) is still in place, but its tool results may not be in this session. " +
    "Check what is already done before you repeat anything, then finish what the note asks without starting earlier work over. " +
    `${STOPPED_HELPERS_NOTE}]\n\n${note}` + (open ? `\n\n(The person's message it follows, still without a final reply:\n${open})` : "");
}

export function restartHelpersPrompt(text: string, helpers: readonly string[], wrote: boolean, cause: PickupCause = "restart"): string {
  const said = wrote ? "You had already written to them about it, so do not send that again." : "You had not replied to them yet.";
  return `[${STOPPED_BY[cause]} and stopped helpers that were still working on the person's message below. ${said} ` +
    `This note is from later.dog, not typed by the person. Stopped: ${namedHelpers(helpers)}. ` +
    `${STOPPED_HELPERS_NOTE} Finish anything of your own that was still open, and speak up when there is news.]\n\n` + text;
}

export function carryingHelpersNotice(name: string, cause: PickupCause = "restart"): string {
  return `${STOPPED_BY[cause]} and stopped ${name}'s helpers, so ${name} is carrying them on.`;
}

export function helpersStoppedLine(name: string): string {
  return `later.dog restarted and stopped ${name}'s helpers. Send ${name} a message to carry them on.`;
}

export function channelHelpersStoppedLine(name?: string): string {
  return `later.dog restarted and stopped ${name ? `${name}'s` : "a dog's"} helpers here. Send a message to carry them on.`;
}

export function helpersNotice(line: string): NewMessage {
  return { role: "bot", kind: "activity", tool: { name: `notice: ${line}`, ok: true } };
}

export function personsHelpers(kept: readonly string[] | undefined, cut: readonly CutHelper[] | undefined, theRequests: (helper: CutHelper) => boolean, cause?: TurnCause): string[] {
  return [...new Set([
    ...(kept ?? []),
    ...(cut ?? []).filter((helper) => !theRequests(helper)).map((helper) => helper.label),
    ...(cause?.kind === "helpers" ? cause.helpers : []),
  ])];
}

export interface UnpickedHelpersHost {
  pickedUp(threadId: string): boolean;
  chat(threadId: string): { channel: false; name: string } | { channel: true; name?: string } | null;
  append(threadId: string, message: NewMessage): unknown;
}

export function sayUnpickedHelpers(threadIds: Iterable<string>, host: UnpickedHelpersHost): void {
  for (const threadId of threadIds) {
    if (host.pickedUp(threadId)) continue;
    const chat = host.chat(threadId);
    if (!chat) continue;
    host.append(threadId, helpersNotice(chat.channel ? channelHelpersStoppedLine(chat.name) : helpersStoppedLine(chat.name)));
  }
}

export function helpersCouldNotLine(name: string, reason: string): string {
  const why = reason.replace(/\s+/g, " ").trim().replace(/[.\s]+$/, "") || "they could not start";
  return `later.dog restarted and stopped ${name}'s helpers, and they could not be carried on: ${why}. Send ${name} a message to carry them on.`;
}

export function pickingUpNotice(name: string, cause: PickupCause = "restart"): string {
  return `${STOPPED_BY[cause]} while ${name} was working on this, so ${name} is picking it up again.`;
}

export function stoppedPickupLine(name: string): string {
  return `later.dog restarted while ${name} was working on this. You stopped it, so ${name} did not pick it up again.`;
}

const MAY_BE_DONE = "Some of it may already be done, so check first.";

export function wakeLeftLine(name: string): string {
  return `later.dog restarted while ${name} was carrying on, and ${name} has not picked it up again. ${MAY_BE_DONE} Send a message to carry on.`;
}

export function restartedAgainLine(name: string): string {
  return `later.dog restarted again before ${name} finished this. ${MAY_BE_DONE} Send it again to try once more.`;
}

export function notOwnerLine(name: string): string {
  return `later.dog restarted before ${name} replied. ${MAY_BE_DONE} Send your message again to retry.`;
}

export function tooOldLine(name: string): string {
  return `later.dog was off for a while, so ${name} did not pick this up again. ${MAY_BE_DONE} Send it again to carry on.`;
}

export function channelReplyCutLine(name: string): string {
  return `later.dog restarted while ${name} was replying here, so that reply was cut. ${MAY_BE_DONE} Send your message again to retry.`;
}

export function scheduledCallCutLine(name: string): string {
  return `later.dog restarted during this scheduled call, so ${name} did not finish it. ${MAY_BE_DONE}`;
}

export function couldNotLine(name: string, reason: string): string {
  const why = reason.replace(/\s+/g, " ").trim().replace(/[.\s]+$/, "") || "it could not start";
  return `later.dog restarted before ${name} replied and could not pick it up again: ${why}. ${MAY_BE_DONE} Send it again to retry.`;
}

export function inFlight(task: InflightTask): boolean {
  return task.busy === true || task.activity === "working" || task.activity === "waiting-on-you" || task.activity === "parked.computer";
}

export function answersPerson(message: Message, carriesOnAfterLimit = false, cutMidTurn = false): boolean {
  if (message.role === "user") return false;
  switch (message.kind) {
    case "text":
      return Boolean(message.text?.trim() || message.attachments?.length);
    case "screen":
    case "digest":
    case "compaction":
      return false;
    case "activity": {
      if (message.comm || message.threadRef || message.cloudTask) return !cutMidTurn;
      const tool = message.tool;
      if (!tool || tool.statusLine || tool.compaction || tool.ok !== false || tool.itemId || isRepeatedCallLine(tool.name)) return false;
      return !(carriesOnAfterLimit && tool.quota);
    }
    case "options": {
      const card = message.card;
      return Boolean(card && !card.answered && !card.dismissed && !card.expired);
    }
    case "connector": {
      const connector = message.connector;
      return Boolean(connector && !connector.dismissed && !connector.resumed && connector.status !== "connected");
    }
    case "secret": {
      const secret = message.secret;
      return Boolean(secret && !secret.provided && !secret.dismissed && !secret.superseded);
    }
    default:
      return true;
  }
}

function finalWords(message: Message, lastTurnId: string | undefined): boolean {
  if (!message.text?.trim() && !message.attachments?.length) return false;
  if (lastTurnId !== undefined && message.turnId !== lastTurnId) return false;
  if (message.turnTerminal === true) return true;
  return message.turnId === undefined && !endsOnPromise(message.text);
}

export function arrivedFromADog(message: Message): boolean {
  return message.kind === "text"
    ? message.roomRequest?.phase === "request" && Boolean(message.from)
    : message.comm?.direction === "from" && !message.from;
}

const saidByThisDog = (message: Message): boolean =>
  message.role === "bot" && message.kind === "text" && Boolean(message.text?.trim()) && !arrivedFromADog(message);

const toldThePerson = (message: Message): boolean => saidByThisDog(message) && message.roomRequest?.phase !== "reply";

export function answeredBeforeADog(after: readonly Message[], carriesOnAfterLimit = false, cutMidTurn = false): boolean {
  const from = after.findIndex(arrivedFromADog);
  return from > 0 && answeredSince(after.slice(0, from), carriesOnAfterLimit, cutMidTurn);
}

function withoutRepliesToTeammates(rows: readonly Message[]): readonly Message[] {
  const forTeammates = (message: Message) => message.roomRequest?.phase === "reply";
  const turns = new Set(rows.flatMap((message) => forTeammates(message) && message.turnId ? [message.turnId] : []));
  return rows.filter((message) => !forTeammates(message) && !(message.turnId && turns.has(message.turnId)));
}

export function answeredSince(after: readonly Message[], carriesOnAfterLimit = false, cutMidTurn = false): boolean {
  if (answeredBeforeADog(after, carriesOnAfterLimit, cutMidTurn)) return true;
  const own = withoutRepliesToTeammates(after);
  const lastTurnId = own.findLast((message) => message.turnId && !message.tool?.statusLine)?.turnId;
  const lastToolCall = own.findLastIndex((message) => message.kind === "activity" && Boolean(message.tool?.itemId));
  return own.some((message, index) => !arrivedFromADog(message) && (message.role === "bot" && message.kind === "text"
    ? finalWords(message, lastTurnId)
    : answersPerson(message, carriesOnAfterLimit, cutMidTurn) && !(message.tool?.ok === false && index < lastToolCall)));
}

const workedOn = (message: Message): boolean =>
  message.role === "bot" && (message.kind === "text" ? Boolean(message.text?.trim()) : Boolean(message.tool?.itemId));

export function triedTooOften(after: readonly Message[], planned: boolean): boolean {
  const starts = after.flatMap((message, at) => (message.tool?.pickup === "restart" ? [at] : []));
  if (!planned) return starts.length >= 1;
  const fruitless = starts.filter((from, index) => !after.slice(from + 1, starts[index + 1]).some(workedOn)).length;
  return fruitless >= PLANNED_PICKUP_TRIES || starts.length >= PLANNED_PICKUP_CEILING;
}

const writtenSince = (after: readonly Message[], since: number | undefined): readonly Message[] =>
  since === undefined ? after : after.filter((message) => message.at >= since);

export type PickupPlan =
  | { kind: "none"; why: "no-message" | "from-a-dog" | "stopped" | "queued" | "busy" | "routine" | "answered" | "coordinated" | "redelivered" }
  | { kind: "resume"; source: Message }
  | { kind: "note"; source: Message; note: NoteCause; open: string | undefined }
  | { kind: "helpers"; source: Message; helpers: readonly string[]; wrote: boolean; note?: string }
  | { kind: "explain"; source: Message; line: string };

export interface PickupInput {
  path: readonly Message[];
  name: string;
  owner: boolean;
  queued: boolean;
  busy?: boolean;
  routine: (at: number) => boolean;
  carriesOnAfterLimit?: boolean;
  cutHelpers?: readonly CutHelper[];
  keptHelpers?: readonly string[];
  errandSince?: number;
  planned?: boolean;
  since?: number;
  coordinated?: boolean;
  cause?: TurnCause;
  redelivered?: boolean;
  now: number;
}

export function planPickup(input: PickupInput): PickupPlan {
  const { path, name } = input;
  const at = path.findLastIndex((message) => message.role === "user");
  if (at === -1) return { kind: "none", why: "no-message" };
  const source = path[at]!;
  const cause = input.cause && input.cause.kind !== "message" && (input.cause.at === undefined || source.at <= input.cause.at) ? input.cause : undefined;
  const { errandSince } = input;
  const errandTookTheTurn = errandSince !== undefined && source.at < errandSince;
  const note = cause?.kind === "note" && !errandTookTheTurn ? cause : undefined;
  const fromADog = Boolean(source.peerAsk || source.aside);
  if (!note && fromADog) return { kind: "none", why: "from-a-dog" };
  if (source.requestCancelled) return { kind: "none", why: "stopped" };
  const theirs = personsHelpers(input.keptHelpers, input.cutHelpers, startedForTheRequest(path, errandSince), cause);
  const owedBehindErrand = errandTookTheTurn && theirs.length > 0;
  if (input.queued || source.queued) return { kind: "none", why: "queued" };
  if (input.busy && !owedBehindErrand) return { kind: "none", why: "busy" };
  const routine = input.routine(source.at);
  if (!note && routine) return { kind: "none", why: "routine" };
  if (errandTookTheTurn && !theirs.length) return { kind: "none", why: "from-a-dog" };
  if (!input.owner && theirs.length) return { kind: "explain", source, line: helpersStoppedLine(name) };
  const after = path.slice(at + 1);
  if (!note && !owedBehindErrand && answeredBeforeADog(after, input.carriesOnAfterLimit, true)) return { kind: "none", why: "answered" };
  const carrying = theirs.length > 0;
  if (!carrying && input.coordinated) return { kind: "none", why: "coordinated" };
  if (!carrying && (cause?.kind === "redelivered" || (note && input.redelivered))) return { kind: "none", why: "redelivered" };
  if (!carrying && !note && answeredSince(writtenSince(after, input.since), input.carriesOnAfterLimit, true)) return { kind: "none", why: "answered" };
  const explain = (line: string): PickupPlan => ({ kind: "explain", source, line: carrying ? helpersStoppedLine(name) : note ? wakeLeftLine(name) : line });
  if (triedTooOften(writtenSince(after, note?.at), input.planned === true)) return explain(restartedAgainLine(name));
  if (!input.owner) return { kind: "explain", source, line: note ? wakeLeftLine(name) : notOwnerLine(name) };
  const lastSeen = Math.max(source.at, cause?.at ?? 0, ...after.map((message) => message.at));
  if (input.now - lastSeen > PICKUP_MAX_AGE_MS) return explain(tooOldLine(name));
  if (carrying) return { kind: "helpers", source, helpers: theirs, wrote: after.some(toldThePerson), ...(note ? { note: note.note } : {}) };
  if (!note) return { kind: "resume", source };
  const before = after.filter((message) => note.at === undefined || message.at < note.at);
  const open = fromADog || routine || answeredSince(before, true) ? undefined : source.text;
  return { kind: "note", source, note, open };
}

function isInflightTurn(value: unknown): value is InflightTurn {
  const turn = value as Partial<InflightTurn> | null;
  return Boolean(turn) && typeof turn!.threadId === "string" && typeof turn!.botId === "string" && typeof turn!.since === "number";
}

export function fileInflightLedger(path: string): InflightLedger {
  return fileListLedger(path, isInflightTurn);
}

export function createInflightTurns(ledger: InflightLedger, options: { now?: () => number; stopping?: () => boolean } = {}) {
  const now = options.now ?? Date.now;
  const stopping = options.stopping ?? (() => false);
  let leftovers: InflightTurn[] = [];
  try { leftovers = ledger.read(); } catch (error) {
    console.error("[restart-pickup] could not read the turns left running", error);
  }
  const open = new Map<string, InflightTurn>();
  const taken = new Set<string>();
  const leftOut = new Set<string>();
  const starting = new Map<string, TurnCause>();

  const save = () => {
    try { ledger.write([...leftovers, ...open.values()]); } catch (error) {
      console.error("[restart-pickup] could not save the running turns", error);
    }
  };

  return {
    sync(botId: string, tasks: readonly InflightTask[]): void {
      let changed = false;
      const running = new Set<string>();
      for (const task of tasks) {
        if (!inFlight(task)) leftOut.delete(task.threadId);
        if (!inFlight(task) || leftOut.has(task.threadId)) continue;
        running.add(task.threadId);
        if (open.get(task.threadId)?.botId === botId) continue;
        const cause = starting.get(task.threadId);
        starting.delete(task.threadId);
        open.set(task.threadId, { threadId: task.threadId, botId, since: now(), ...(cause ? { cause } : {}) });
        changed = true;
      }
      if (!stopping()) {
        for (const [threadId, turn] of open) {
          if (turn.botId !== botId || turn.channel || running.has(threadId)) continue;
          open.delete(threadId);
          changed = true;
        }
      }
      if (changed) save();
    },

    turnStarts(threadId: string, cause: TurnCause): void {
      if (stopping()) return;
      const kept = keptCause(cause, now());
      const turn = open.get(threadId);
      if (!turn || turn.channel) {
        if (kept) starting.set(threadId, kept);
        else starting.delete(threadId);
        return;
      }
      const { cause: _earlier, ...rest } = turn;
      open.set(threadId, kept ? { ...rest, cause: kept } : rest);
      save();
    },

    leaveOut(threadId: string): void {
      leftOut.add(threadId);
    },

    forget(botId: string): void {
      if (stopping()) return;
      let changed = false;
      for (const [threadId, turn] of open) {
        if (turn.botId !== botId) continue;
        open.delete(threadId);
        changed = true;
      }
      if (changed) save();
    },

    channels(speaking: ReadonlyArray<{ threadId: string; botId: string }>): void {
      let changed = false;
      const live = new Set(speaking.map((turn) => turn.threadId));
      for (const { threadId, botId } of speaking) {
        if (open.get(threadId)?.botId === botId) continue;
        open.set(threadId, { threadId, botId, since: now(), channel: true });
        changed = true;
      }
      if (!stopping()) {
        for (const [threadId, turn] of open) {
          if (!turn.channel || live.has(threadId)) continue;
          open.delete(threadId);
          changed = true;
        }
      }
      if (changed) save();
    },

    keepHelpers(labels: ReadonlyMap<string, readonly string[]>): void {
      let changed = false;
      leftovers = leftovers.map((turn) => {
        const cut = labels.get(turn.threadId);
        if (!cut?.length) return turn;
        changed = true;
        return { ...turn, helpers: [...new Set([...(turn.helpers ?? []), ...cut])] };
      });
      if (changed) save();
    },

    markPlanned(): void {
      if (!open.size && !taken.size) return;
      for (const [threadId, turn] of open) open.set(threadId, { ...turn, planned: true });
      leftovers = leftovers.map((turn) => (taken.has(turn.threadId) ? { ...turn, planned: true } : turn));
      save();
    },

    cutByPlannedStop(threadId: string): boolean {
      return leftovers.some((turn) => turn.threadId === threadId && turn.planned === true);
    },

    waitsForPickup(threadId: string): boolean {
      return leftovers.some((turn) => turn.threadId === threadId && !turn.channel);
    },

    adopt(turns: readonly InflightTurn[]): number {
      const known = new Set([...leftovers, ...open.values()].map((turn) => turn.threadId));
      const added = turns.filter((turn) => !known.has(turn.threadId));
      if (!added.length) return 0;
      leftovers = [...leftovers, ...added];
      save();
      return added.length;
    },

    takeLeftovers(): InflightTurn[] {
      const fresh = leftovers.filter((turn) => !taken.has(turn.threadId));
      for (const turn of fresh) taken.add(turn.threadId);
      return fresh;
    },

    settle(threadId: string): void {
      if (stopping() || !taken.delete(threadId)) return;
      leftovers = leftovers.filter((turn) => turn.threadId !== threadId);
      save();
    },

    running(): InflightTurn[] {
      return [...open.values()];
    },
  };
}

export interface RestartPickupHost {
  path(threadId: string): readonly Message[];
  dog(threadId: string): { botId: string; name: string } | null;
  owner(threadId: string): boolean;
  queued(botId: string, threadId: string): boolean;
  busy(botId: string, threadId: string): boolean;
  routine(threadId: string, at: number): boolean;
  carriesOnAfterLimit(): boolean;
  cutHelpers?(threadId: string): readonly CutHelper[];
  errandSince?(threadId: string): number | undefined;
  append(threadId: string, message: NewMessage): Message;
  patch(threadId: string, messageId: string, patch: Partial<Message>): unknown;
  start(botId: string, threadId: string, prompt: string, requestMessageId: string, cause: TurnCause): Promise<unknown>;
  redelivers?(threadId: string, cause: TurnCause): boolean;
  blocked(error: unknown): boolean;
  stopped?(threadId: string): boolean;
  settled?(threadId: string): void;
  halted?(): boolean;
  coordinated?(threadId: string, since: number): boolean;
  now?: () => number;
  later?: (run: () => void, ms: number) => void;
  retryMs?: number;
  retryForMs?: number;
  log?: (line: string) => void;
}

export type PickupOutcome =
  | { threadId: string; kind: "none"; why: string }
  | { threadId: string; kind: "explained"; line: string }
  | { threadId: string; kind: "resumed"; sourceId: string }
  | { threadId: string; kind: "waiting"; sourceId: string };

const reasonOf = (error: unknown) => error instanceof Error ? error.message : String(error);

export async function pickUpAfterRestart(host: RestartPickupHost, turns: readonly InflightTurn[], cause: PickupCause = "restart"): Promise<PickupOutcome[]> {
  const now = host.now ?? Date.now;
  const later = host.later ?? ((run: () => void, ms: number) => { setTimeout(run, ms).unref?.(); });
  const retryMs = host.retryMs ?? PICKUP_RETRY_MS;
  const retryFor = host.retryForMs ?? PICKUP_RETRY_FOR_MS;
  const log = host.log ?? ((line: string) => console.info(line));
  const outcomes: PickupOutcome[] = [];
  const seen = new Set<string>();

  type Cut = Extract<PickupPlan, { kind: "helpers" }>;
  type Woken = Extract<PickupPlan, { kind: "note" }>;
  const stillWaiting = (threadId: string, sourceId: string, noticeId: string, plan: Cut | Woken | undefined, since: number | undefined) => {
    const path = host.path(threadId);
    const at = path.findLastIndex((message) => message.role === "user");
    if (at === -1 || path[at]!.id !== sourceId) return false;
    if (plan?.kind === "note") return true;
    return plan
      ? !path.slice(path.findIndex((message) => message.id === noticeId) + 1).some(toldThePerson)
      : !answeredSince(writtenSince(path.slice(at + 1), since), host.carriesOnAfterLimit(), true);
  };
  const promptFor = (source: Message, plan: Cut | Woken | undefined): [string, TurnCause] => {
    if (plan?.kind === "note") return [restartNotePrompt(plan.note.note, plan.open, cause), plan.note];
    if (!plan) return [restartPickupPrompt(source.text ?? "", cause), { kind: "message" }];
    const noted = plan.note ? `\n\n(The note from later.dog you were acting on:\n${plan.note})` : "";
    return [restartHelpersPrompt(source.text ?? "", plan.helpers, plan.wrote, cause) + noted, { kind: "helpers", helpers: plan.helpers }];
  };

  type Attempt = { kind: "resumed" } | { kind: "waiting" } | { kind: "failed"; line: string };
  const attempt = async (dog: { botId: string; name: string }, threadId: string, source: Message, noticeId: string, until: number, since: number, plan?: Cut | Woken): Promise<Attempt> => {
    try {
      const [prompt, turnStartedBy] = promptFor(source, plan);
      await host.start(dog.botId, threadId, prompt, source.id, turnStartedBy);
      log(`restart pickup: ${threadId} picked up again`);
      host.settled?.(threadId);
      return { kind: "resumed" };
    } catch (error) {
      if (host.halted?.()) return { kind: "waiting" };
      if (host.blocked(error) && now() < until) {
        later(() => {
          if (host.halted?.()) return;
          if (host.stopped?.(threadId)) {
            host.patch(threadId, noticeId, { tool: { name: `recovery: ${stoppedPickupLine(dog.name)}`, ok: true, pickup: "restart" } });
            host.settled?.(threadId);
            return;
          }
          if (!stillWaiting(threadId, source.id, noticeId, plan, since) || host.queued(dog.botId, threadId)) {
            host.settled?.(threadId);
            return;
          }
          void attempt(dog, threadId, source, noticeId, until, since, plan);
        }, retryMs);
        log(`restart pickup: ${threadId} waits for a free slot`);
        return { kind: "waiting" };
      }
      const reason = host.blocked(error) ? `${dog.name} stayed busy with other work` : reasonOf(error);
      const line = plan?.kind === "helpers" ? helpersCouldNotLine(dog.name, reason) : couldNotLine(dog.name, reason);
      host.patch(threadId, noticeId, { tool: { ...failedTurnTool(line, { written: true }), pickup: "restart" } });
      log(`restart pickup: ${threadId} could not start: ${reason}`);
      host.settled?.(threadId);
      return { kind: "failed", line };
    }
  };

  const leftAlone = (threadId: string, outcome: PickupOutcome) => {
    outcomes.push(outcome);
    host.settled?.(threadId);
  };

  for (const turn of turns) {
    if (host.halted?.()) break;
    if (seen.has(turn.threadId)) continue;
    seen.add(turn.threadId);
    try {
      const dog = host.dog(turn.threadId);
      if (!dog) {
        leftAlone(turn.threadId, { threadId: turn.threadId, kind: "none", why: "gone" });
        continue;
      }
      const cutHelpers = host.cutHelpers?.(turn.threadId);
      const errandSince = host.errandSince?.(turn.threadId);
      const passOver = (why: string) => {
        if (!personsHelpers(turn.helpers, cutHelpers, startedForTheRequest(host.path(turn.threadId), errandSince), turn.cause).length) {
          leftAlone(turn.threadId, { threadId: turn.threadId, kind: "none", why });
          return;
        }
        const line = helpersStoppedLine(dog.name);
        host.append(turn.threadId, helpersNotice(line));
        leftAlone(turn.threadId, { threadId: turn.threadId, kind: "explained", line });
      };
      if (host.stopped?.(turn.threadId)) {
        passOver("stopped");
        continue;
      }
      const plan = planPickup({
        path: host.path(turn.threadId),
        name: dog.name,
        owner: host.owner(turn.threadId),
        queued: host.queued(dog.botId, turn.threadId),
        busy: host.busy(dog.botId, turn.threadId),
        routine: (at) => host.routine(turn.threadId, at),
        carriesOnAfterLimit: host.carriesOnAfterLimit(),
        cutHelpers,
        keptHelpers: turn.helpers,
        errandSince,
        planned: turn.planned === true,
        since: turn.since,
        coordinated: host.coordinated?.(turn.threadId, turn.since),
        cause: turn.cause,
        redelivered: turn.cause ? host.redelivers?.(turn.threadId, turn.cause) : false,
        now: now(),
      });
      if (plan.kind === "none") {
        passOver(plan.why);
        continue;
      }
      if (plan.kind === "explain") {
        host.append(turn.threadId, { role: "bot", kind: "activity", tool: { ...failedTurnTool(plan.line, { written: true }), pickup: "restart" } });
        leftAlone(turn.threadId, { threadId: turn.threadId, kind: "explained", line: plan.line });
        continue;
      }
      const notice = host.append(turn.threadId, {
        role: "bot", kind: "activity", tool: { name: `recovery: ${plan.kind === "helpers" ? carryingHelpersNotice(dog.name, cause) : pickingUpNotice(dog.name, cause)}`, ok: true, pickup: "restart" },
      });
      const result = await attempt(dog, turn.threadId, plan.source, notice.id, now() + retryFor, turn.since, plan.kind === "resume" ? undefined : plan);
      outcomes.push(result.kind === "failed"
        ? { threadId: turn.threadId, kind: "explained", line: result.line }
        : { threadId: turn.threadId, kind: result.kind, sourceId: plan.source.id });
    } catch (error) {
      log(`restart pickup: ${turn.threadId} could not be checked: ${reasonOf(error)}`);
      leftAlone(turn.threadId, { threadId: turn.threadId, kind: "none", why: "error" });
    }
  }
  return outcomes;
}
