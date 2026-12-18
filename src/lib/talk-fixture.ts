import type { Message } from "@/state/store";
import type { WireExchange } from "../../shared/room-exchange";
import { groupTranscript, planTranscript } from "./activity-runs";
import { foldExchanges, quietTranscriptItemShown } from "./quiet-lines";
import { foldTalk, type TalkItem, type TalkTranscriptItem } from "./talk-runs";
import { foldTeams } from "./team-block";

export const TALK_START = new Date(2026, 10, 14, 9, 0).getTime();
export const TALK_LEAD = { botId: "lead", name: "Lead", color: "green" as const };

export interface TalkDog { id: string; name: string }
export const ACORN: TalkDog = { id: "h1", name: "Acorn" };
export const BIRCH: TalkDog = { id: "h2", name: "Birch" };
export const CEDAR: TalkDog = { id: "h3", name: "Cedar" };
export const DUNE: TalkDog = { id: "h4", name: "Dune" };

const comm = (dog: TalkDog, direction: "to" | "from") => ({ groupId: `dm-${dog.id}`, threadId: `dm-${dog.id}-t`, withBotId: dog.id, withName: dog.name, withColor: "blue" as const, direction });

export function heardFrom(dog: TalkDog, minute: number): Message {
  return { id: `from-${dog.id}-${minute}`, role: "bot", kind: "activity", at: TALK_START + minute * 60_000, turnId: `turn-${minute}`, tool: { name: `Message from @${dog.name}`, ok: true }, comm: comm(dog, "from") };
}

export function askedOf(dog: TalkDog, minute: number, status: WireExchange["status"]): Message {
  const exchange: WireExchange = {
    id: `req-${dog.id}-${minute}`, status, owner: { dog: TALK_LEAD.name, person: false }, from: TALK_LEAD.name, to: dog.name, request: `Take lane ${dog.name}`,
    ...(status === "completed" ? { reply: "Done." } : {}),
  };
  return {
    id: `sent-${dog.id}-${minute}`, role: "bot", kind: "activity", at: TALK_START + minute * 60_000, turnId: `turn-${minute}`, from: TALK_LEAD,
    handoffId: exchange.id, exchange, tool: { name: `Sent to ${dog.name}`, ok: true }, comm: comm(dog, "to"),
  };
}

export function said(id: string, minute: number): Message {
  return { id, role: "bot", kind: "text", at: TALK_START + minute * 60_000, text: "Two lanes are merged.", turnId: `turn-${minute}` };
}

export function hiddenStep(id: string, minute: number): Message {
  return { id, role: "bot", kind: "activity", at: TALK_START + minute * 60_000, turnId: `turn-${minute}`, tool: { name: "Bash", ok: true } };
}

export function chatItems(messages: Message[]): TalkTranscriptItem[] {
  const renders = (item: Parameters<typeof quietTranscriptItemShown>[0]) => quietTranscriptItemShown(item, false);
  return foldTalk(foldTeams(foldExchanges(groupTranscript(messages, planTranscript(messages, { quiet: true })), { renders }), renders), renders);
}

export function talkOf(messages: Message[]): TalkItem {
  const talk = chatItems(messages).find((item) => item.kind === "talk");
  if (talk?.kind !== "talk") throw new Error("no run in these messages");
  return talk;
}
