import { failedTurnCause } from "./failed-turn.ts";
import { foldsAway } from "./folded-answer.ts";
import { isRoutinePrompt } from "./routine-prompt.ts";

const SENT_BY_A_MACHINE = /^(?:laterdog_[0-9a-f]{32}_\d+|inbox-.*)$/;

export type SaidRow = Parameters<typeof foldsAway>[0] & {
  text?: string;
  card?: { title: string; answered?: string; dismissed?: boolean; expired?: boolean };
  connector?: { status: string; dismissed?: boolean };
  secret?: { provided?: boolean; dismissed?: boolean; superseded?: boolean };
  tool?: { name: string; ok?: boolean };
  roomRequest?: unknown;
  peerAsk?: unknown;
  peerPost?: unknown;
  sendId?: string;
  fromRoutine?: boolean;
  ownersRoutine?: boolean;
};

export function speaks(row: SaidRow): boolean {
  if (row.roomRequest || row.peerAsk || row.peerPost || isRoutinePrompt(row) || foldsAway(row)) return false;
  if (row.sendId && SENT_BY_A_MACHINE.test(row.sendId)) return false;
  switch (row.kind) {
    case "text": return Boolean(row.text?.trim() || row.attachments?.length);
    case "options": return Boolean(row.card?.title.trim());
    case "connector":
    case "secret":
    case "routine.run": return Boolean(row.text?.trim());
    case "activity": return row.tool?.ok === false && Boolean(failedTurnCause(row.tool.name));
    default: return false;
  }
}

export function settledCard({ kind, card, connector, secret }: SaidRow): boolean {
  if (kind === "options") return Boolean(card && (card.answered !== undefined || card.dismissed || card.expired));
  if (kind === "connector") return Boolean(connector && (connector.status === "connected" || connector.dismissed));
  if (kind === "secret") return Boolean(secret && (secret.provided || secret.dismissed || secret.superseded));
  return false;
}
