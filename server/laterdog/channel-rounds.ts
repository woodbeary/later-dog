import { failedTurnTool } from "../../shared/failed-turn.ts";
import type { WireMessage } from "../../shared/wire.ts";
import { fileListLedger, type ListLedger } from "./list-ledger.ts";
import {
  answeredSince, channelReplyCutLine, couldNotLine, notOwnerLine, PICKUP_MAX_AGE_MS, pickingUpNotice, PLANNED_PICKUP_CEILING,
  restartedAgainLine, restartPickupPrompt, scheduledCallCutLine, tooOldLine, triedTooOften,
} from "./restart-pickup.ts";

type Message = WireMessage;
type NewMessage = Omit<Message, "id" | "at">;

export interface ChannelTurn {
  botId: string;
  since: number;
}

export interface ChannelRound {
  id: string;
  groupId: string;
  threadId: string;
  messageId: string;
  botIds?: string[];
  speaking?: ChannelTurn;
  cut?: ChannelTurn[];
  spoke?: string[];
  planned?: boolean;
  tries?: Record<string, number>;
}

export type ChannelRoundLedger = ListLedger<ChannelRound>;

function isChannelRound(value: unknown): value is ChannelRound {
  const round = value as Partial<ChannelRound> | null;
  return Boolean(round) && typeof round!.id === "string" && typeof round!.groupId === "string" &&
    typeof round!.threadId === "string" && typeof round!.messageId === "string";
}

export function fileChannelRounds(path: string): ChannelRoundLedger {
  return fileListLedger(path, isChannelRound);
}

export function createChannelRounds(ledger: ChannelRoundLedger, options: { now?: () => number; stopping?: () => boolean } = {}) {
  const now = options.now ?? Date.now;
  const stopping = options.stopping ?? (() => false);
  let leftovers: ChannelRound[] = [];
  try { leftovers = ledger.read(); } catch (error) {
    console.error("[channel-rounds] could not read the channel messages left waiting", error);
  }
  const open = new Map<string, ChannelRound>();
  const taken = new Set<string>();

  const save = () => {
    try { ledger.write([...leftovers, ...open.values()]); } catch (error) {
      console.error("[channel-rounds] could not save the waiting channel messages", error);
    }
  };

  return {
    open(round: ChannelRound): void {
      open.set(round.id, { ...round });
      save();
    },

    choose(id: string, botIds: readonly string[]): void {
      const round = open.get(id);
      if (!round) return;
      round.botIds = [...botIds];
      save();
    },

    speaking(id: string, botId: string): void {
      const round = open.get(id);
      if (!round) return;
      round.speaking = { botId, since: now() };
      if (round.botIds && !round.botIds.includes(botId)) round.botIds.push(botId);
      save();
    },

    mentioned(id: string, botIds: readonly string[]): void {
      const round = open.get(id);
      if (!round || !botIds.length) return;
      round.botIds = [...botIds, ...(round.botIds ?? []).filter((waiting) => !botIds.includes(waiting))];
      save();
    },

    replied(id: string, botId: string): void {
      const round = open.get(id);
      if (!round || stopping()) return;
      const rest = (round.botIds ?? []).filter((waiting) => waiting !== botId);
      round.botIds = rest;
      round.spoke = [...new Set([...(round.spoke ?? []), botId])];
      if (round.speaking?.botId === botId) delete round.speaking;
      if (round.cut) round.cut = round.cut.filter((turn) => turn.botId !== botId);
      if (!rest.length) open.delete(id);
      save();
    },

    close(id: string): void {
      if (stopping() || !open.delete(id)) return;
      save();
    },

    markPlanned(): void {
      if (!open.size && !taken.size) return;
      for (const [id, round] of open) open.set(id, { ...round, planned: true });
      leftovers = leftovers.map((round) => (taken.has(round.id) ? { ...round, planned: true } : round));
      save();
    },

    cutByPlannedStop(threadId: string): boolean {
      return leftovers.some((round) => round.threadId === threadId && round.planned === true);
    },

    takeLeftovers(): ChannelRound[] {
      const fresh = leftovers.filter((round) => !taken.has(round.id));
      for (const round of fresh) taken.add(round.id);
      return fresh;
    },

    settle(id: string): void {
      if (stopping() || !taken.delete(id)) return;
      leftovers = leftovers.filter((round) => round.id !== id);
      save();
    },

    waiting(): ChannelRound[] {
      return [...leftovers, ...open.values()];
    },
  };
}

export type ChannelRounds = ReturnType<typeof createChannelRounds>;

export interface ChannelResume {
  groupId: string;
  threadId: string;
  message: Message;
  botIds?: string[];
  prompts: ReadonlyMap<string, string>;
  carried: Required<Pick<ChannelRound, "tries" | "cut" | "spoke">>;
  turnsAhead: Promise<unknown>;
}

export interface ChannelRoundHost {
  members(groupId: string, threadId: string): ReadonlyArray<{ botId: string; name: string; color: string }> | null;
  path(threadId: string): readonly Message[];
  owner(threadId: string): boolean;
  routine(threadId: string, at: number): boolean;
  told(threadId: string): boolean;
  runsAgain(groupId: string, threadId: string, botId: string, since: number): boolean;
  carriesOnAfterLimit(): boolean;
  append(threadId: string, message: NewMessage): Message;
  resume(round: ChannelResume): Promise<unknown> | void;
  now?(): number;
}

const fromCalendar = (message: Message): boolean => message.sendId?.startsWith("calendar_") === true;

function resumeRound(host: ChannelRoundHost, round: ChannelRound, ahead: Map<string, Promise<unknown>>): void {
  const members = host.members(round.groupId, round.threadId);
  if (!members || host.told(round.threadId)) return;
  const path = host.path(round.threadId);
  const at = path.findIndex((message) => message.id === round.messageId);
  const source = path[at];
  if (!source || source.requestCancelled || source.fromRoutine || host.routine(round.threadId, source.at)) return;
  const after = path.slice(at + 1);
  const answered = (rows: readonly Message[], botId: string) =>
    answeredSince(rows.filter((message) => message.from?.botId === botId), host.carriesOnAfterLimit(), true);
  const newer = after.findIndex((message) => message.role === "user");
  const sinceNewer = newer === -1 ? [] : after.slice(newer + 1);
  if (!round.botIds && members.some((member) => answered(sinceNewer, member.botId))) return;
  const interrupted = new Map([...(round.speaking ? [round.speaking] : []), ...(round.cut ?? [])].map((turn) => [turn.botId, turn.since]));
  const done = new Set([...interrupted].flatMap(([botId, since]) =>
    answered(after.filter((message) => message.at >= since), botId) || host.runsAgain(round.groupId, round.threadId, botId, since) ? [botId] : []));
  const over = (botId: string) => done.has(botId) || answered(sinceNewer, botId);
  const botIds = round.botIds?.filter((id) => !over(id) && members.some((member) => member.botId === id));
  if (botIds && !botIds.length) return;
  const cut = members.filter((member) => interrupted.has(member.botId) && !over(member.botId));
  const fresh = cut.find((member) => member.botId === round.speaking?.botId);
  const name = (fresh ?? cut[0] ?? members.find((member) => member.botId === botIds?.[0]))?.name ?? "a dog";
  const explain = (line: string, who = name) => {
    const shown = fromCalendar(source) ? scheduledCallCutLine(who) : line;
    host.append(round.threadId, { role: "bot", kind: "activity", tool: { ...failedTurnTool(shown, { written: true }), pickup: "restart" } });
  };
  if (!host.owner(round.threadId)) return explain(cut.length ? channelReplyCutLine(name) : notOwnerLine(name));
  const lastSeen = Math.max(source.at, ...after.map((message) => message.at));
  if ((host.now?.() ?? Date.now()) - lastSeen > PICKUP_MAX_AGE_MS) return explain(tooOldLine(name));
  const tries = round.tries ?? {};
  const atRisk = fresh?.botId ?? (round.planned ? undefined : botIds?.[0] ?? "");
  const spent = atRisk !== undefined && ((tries[atRisk] ?? 0) >= (round.planned ? PLANNED_PICKUP_CEILING : 1) ||
    triedTooOften(after.filter((message) => message.from?.botId === atRisk), round.planned === true));
  const givenUp = spent ? atRisk : undefined;
  if (spent) {
    const dropped = members.find((member) => member.botId === givenUp)?.name ?? name;
    explain(restartedAgainLine(dropped), dropped);
  }
  const waiting = botIds?.filter((id) => id !== givenUp);
  if (spent && !waiting?.length) return;
  const stillCut = cut.filter((member) => member.botId !== givenUp);
  if (fresh && !spent) {
    host.append(round.threadId, {
      role: "bot", kind: "activity", from: { botId: fresh.botId, name: fresh.name, color: fresh.color },
      tool: { name: `recovery: ${pickingUpNotice(fresh.name)}`, ok: true, pickup: "restart" },
    });
  }
  const dogs = waiting ?? members.map((member) => member.botId);
  try {
    const finished = host.resume({
      groupId: round.groupId, threadId: round.threadId, message: source,
      ...(waiting ? { botIds: waiting } : {}),
      prompts: new Map(stillCut.map((member) => [member.botId, restartPickupPrompt(source.text ?? "")])),
      carried: {
        tries: atRisk === undefined || spent ? tries : { ...tries, [atRisk]: (tries[atRisk] ?? 0) + 1 },
        cut: stillCut.map((member) => ({ botId: member.botId, since: interrupted.get(member.botId)! })),
        spoke: [...new Set([...(round.spoke ?? []), ...done, ...(round.botIds ?? []).filter(over), ...(givenUp ? [givenUp] : [])])],
      },
      turnsAhead: Promise.all(dogs.flatMap((id) => ahead.get(id) ?? [])),
    });
    if (finished) for (const id of dogs) ahead.set(id, finished);
  } catch (error) {
    explain(couldNotLine(name, error instanceof Error ? error.message : String(error)));
  }
}

export function resumeChannelRounds(host: ChannelRoundHost, rounds: ChannelRounds, leftovers: readonly ChannelRound[]): void {
  const ahead = new Map<string, Promise<unknown>>();
  for (const round of leftovers) {
    try { resumeRound(host, round, ahead); } catch (error) {
      console.error(`[channel-rounds] could not resume the channel message in ${round.threadId}`, error);
    }
    rounds.settle(round.id);
  }
}
