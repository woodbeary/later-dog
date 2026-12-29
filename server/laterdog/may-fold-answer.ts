import { personInRequest } from "./person-in-request.ts";
import type { WireMessage } from "../../shared/wire.ts";

type Row = Pick<WireMessage, "role" | "kind" | "text" | "peerAsk" | "roomRequest" | "turnTerminal">;

const QUESTION = /\?(?=[\s*_`"')\]]|$)/;
const REQUEST = /^\s*(?:can|could|would|will) (?:you|u)\b/i;

function namesOf(person: string | undefined): string[] {
  const full = person?.trim();
  return full ? [...new Set([full, full.split(/\s+/)[0]!])] : [];
}

function speaksTo(words: string, name: string): boolean {
  const literal = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const opening = new RegExp(`^\\s*(?:\\*\\*)?(?:(?:hi|hey|hello)[ ,]+)?(?:@${literal}(?![\\p{L}\\p{N}_-])|${literal}(?:\\s*[,:\\u2014]|\\s+-\\s))`, "iu");
  const waiting = new RegExp(`\\b(?:need ${literal}(?:'s)? (?:decision|answer|call|ok|okay|go-ahead|input|approval)|waiting (?:on|for) ${literal}(?![\\p{L}\\p{N}_-]))`, "iu");
  return words.split("\n").some((line) => opening.test(line)) || waiting.test(words);
}

function questionStillOpen(rows: readonly Row[]): boolean {
  const asked = rows.findLastIndex((row) => row.role === "user" && !row.peerAsk);
  const text = asked < 0 ? "" : rows[asked]!.text ?? "";
  if (!QUESTION.test(text) || REQUEST.test(text)) return false;
  return !rows.slice(asked + 1).some((row) => row.role === "bot" && row.kind === "text" && row.turnTerminal);
}

export function mayFoldAnswer(rows: readonly Row[], requestIds: readonly string[], words: string, person: string | undefined): boolean {
  if (!requestIds.length || requestIds.some((id) => personInRequest(rows, id)) || questionStillOpen(rows)) return false;
  return !namesOf(person).some((name) => speaksTo(words, name));
}
