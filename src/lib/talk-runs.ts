import type { Message } from "@/state/store";
import type { WireWaitingOn } from "../../shared/wire";
import type { TranscriptItem } from "./activity-runs";
import { exchangeSummary, failedExchange, type ExchangeItem, type ExchangeState, type QuietTranscriptItem } from "./quiet-lines";
import { teamRows, type FailedSendItem, type TeamItem, type TeamState } from "./team-block";

export type TalkPart = ExchangeItem | TeamItem;

export interface TalkItem {
  kind: "talk";
  id: string;
  parts: TalkPart[];
  messages: Message[];
}

export type TalkTranscriptItem = QuietTranscriptItem | TeamItem | FailedSendItem | TalkItem;

export const TALK_STARTS_AT = 3;
export const TALK_NAMES_LISTED = 3;
const TALK_NAMES_BEFORE_MORE = 2;

const QUIET_EXCHANGE: ReadonlySet<ExchangeState> = new Set<ExchangeState>(["Done", "Wrote while working"]);
const QUIET_TEAM: ReadonlySet<TeamState> = new Set<TeamState>(["Done", "Asked again"]);

function talkPart(item: QuietTranscriptItem | TeamItem | FailedSendItem): TalkPart | null {
  if (item.kind === "team") return item;
  return item.kind === "exchange" && !failedExchange(item) ? item : null;
}

export function foldTalk(
  items: ReadonlyArray<QuietTranscriptItem | TeamItem | FailedSendItem>,
  renders: (item: TranscriptItem) => boolean = () => true,
): TalkTranscriptItem[] {
  const out: TalkTranscriptItem[] = [];
  let parts: TalkPart[] = [];
  let held: TalkTranscriptItem[] = [];
  const close = () => {
    if (parts.length >= TALK_STARTS_AT) {
      const unseen = held.filter((item) => !parts.includes(item as TalkPart));
      out.push({ kind: "talk", id: `talk:${parts[0]!.id}`, parts, messages: parts.flatMap((part) => part.messages) }, ...unseen);
    } else out.push(...held);
    parts = [];
    held = [];
  };
  for (const item of items) {
    const part = talkPart(item);
    if (part) {
      parts.push(part);
      held.push(item);
      continue;
    }
    if (parts.length && (item.kind === "message" || item.kind === "run") && !renders(item)) {
      held.push(item);
      continue;
    }
    close();
    out.push(item);
  }
  close();
  return out;
}

export function settledParts(
  item: TalkItem,
  thread: readonly Message[] | null,
  working: boolean,
  waitingOn: readonly WireWaitingOn[] = [],
  present?: (botId: string) => boolean,
): TalkPart[] {
  const open = item.parts.findIndex((part) => {
    if (part.kind === "team") return !teamRows(part, thread ?? [], waitingOn, present).every((row) => QUIET_TEAM.has(row.state));
    const summary = exchangeSummary(part, thread, working);
    return Boolean(summary) && !QUIET_EXCHANGE.has(summary!.state);
  });
  const settled = open < 0 ? item.parts : item.parts.slice(0, open);
  return settled.length >= TALK_STARTS_AT ? settled : [];
}

export function talkDogs(parts: readonly TalkPart[]): Array<{ botId: string; name: string; color: ExchangeItem["rows"][number]["withColor"] }> {
  const rows = parts.flatMap((part) => (part.kind === "team" ? part.asks.map((ask) => ask.row) : part.rows));
  const seen = new Set<string>();
  return rows.flatMap((row) => {
    if (seen.has(row.withBotId)) return [];
    seen.add(row.withBotId);
    return [{ botId: row.withBotId, name: row.withName, color: row.withColor }];
  });
}

export function talkCount(parts: readonly TalkPart[]): number {
  return parts.reduce((count, part) => count + (part.kind === "team" ? part.asks.length : part.rows.length), 0);
}

export function talkNames(names: readonly string[]): string {
  if (names.length <= TALK_NAMES_LISTED) return names.join(", ");
  return `${names.slice(0, TALK_NAMES_BEFORE_MORE).join(", ")} +${names.length - TALK_NAMES_BEFORE_MORE}`;
}
