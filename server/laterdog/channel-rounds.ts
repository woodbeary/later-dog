import { failedTurnTool } from "../../shared/failed-turn.ts";
import type { WireMessage } from "../../shared/wire.ts";
import { fileListLedger, type ListLedger } from "./list-ledger.ts";
import {
  answeredSince, channelReplyCutLine, couldNotLine, notOwnerLine, PICKUP_MAX_AGE_MS, pickingUpNotice, PLANNED_PICKUP_CEILING,
  restartedAgainLine, restartPickupPrompt, tooOldLine, triedTooOften,
} from "./restart-pickup.ts";

type Message = WireMessage;
type NewMessage = Omit<Message, "id" | "at">;

export interface ChannelRound {
  id: string;
  groupId: string;
  threadId: string;
  messageId: string;
  botIds?: string[];
  speaking?: { botId: string; since: number };
  planned?: boolean;
  tries?: number;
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

    replied(id: string, botId: string, next: readonly string[] = []): void {
      const round = open.get(id);
      if (!round || stopping()) return;
      const rest = (round.botIds ?? []).filter((waiting) => waiting !== botId);
      for (const added of next) if (!rest.includes(added)) rest.push(added);
      round.botIds = rest;
      if (round.speaking?.botId === botId) delete round.speaking;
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
  tries: number;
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
  resume(round: ChannelResume): void;
  now?(): number;
}

const fromCalendar = (message: Message): boolean => message.sendId?.startsWith("calendar_") === true;

function resumeRound(host: ChannelRoundHost, round: ChannelRound): void {
  const members = host.members(round.groupId, round.threadId);
  if (!members || host.told(round.threadId)) return;
  const path = host.path(round.threadId);
  const at = path.findIndex((message) => message.id === round.messageId);
  const source = path[at];
  if (!source || source.requestCancelled || source.fromRoutine || host.routine(round.threadId, source.at)) return;
  const after = path.slice(at + 1);
  const spoke = round.speaking;
  const done = spoke !== undefined && (
    answeredSince(after.filter((message) => message.at >= spoke.since && message.from?.botId === spoke.botId), host.carriesOnAfterLimit(), true) ||
    host.runsAgain(round.groupId, round.threadId, spoke.botId, spoke.since)
  );
  const botIds = round.botIds?.filter((id) => !(done && id === spoke?.botId) && members.some((member) => member.botId === id));
  if (botIds && !botIds.length) return;
  const cut = spoke && !done ? members.find((member) => member.botId === spoke.botId) : undefined;
  const name = (cut ?? members.find((member) => member.botId === botIds?.[0]))?.name ?? "a dog";
  const explain = (line: string) => {
    if (fromCalendar(source)) return;
    host.append(round.threadId, { role: "bot", kind: "activity", tool: { ...failedTurnTool(line, { written: true }), pickup: "restart" } });
  };
  if (!host.owner(round.threadId)) return explain(cut ? channelReplyCutLine(name) : notOwnerLine(name));
  const lastSeen = Math.max(source.at, ...after.map((message) => message.at));
  if ((host.now?.() ?? Date.now()) - lastSeen > PICKUP_MAX_AGE_MS) return explain(tooOldLine(name));
  const tries = round.tries ?? 0;
  const spent = tries >= (round.planned ? PLANNED_PICKUP_CEILING : 1) || (cut !== undefined && triedTooOften(after, round.planned === true));
  if (spent) return explain(restartedAgainLine(name));
  if (cut) {
    host.append(round.threadId, {
      role: "bot", kind: "activity", from: { botId: cut.botId, name: cut.name, color: cut.color },
      tool: { name: `recovery: ${pickingUpNotice(cut.name)}`, ok: true, pickup: "restart" },
    });
  }
  try {
    host.resume({
      groupId: round.groupId, threadId: round.threadId, message: source, tries: tries + 1,
      ...(botIds ? { botIds } : {}),
      prompts: new Map(cut ? [[cut.botId, restartPickupPrompt(source.text ?? "")]] : []),
    });
  } catch (error) {
    explain(couldNotLine(name, error instanceof Error ? error.message : String(error)));
  }
}

export function resumeChannelRounds(host: ChannelRoundHost, rounds: ChannelRounds, leftovers: readonly ChannelRound[]): void {
  for (const round of leftovers) {
    try { resumeRound(host, round); } catch (error) {
      console.error(`[channel-rounds] could not resume the channel message in ${round.threadId}`, error);
    }
    rounds.settle(round.id);
  }
}
