import { personAsk } from "./asks-person.ts";
import { personInRequest } from "./person-in-request.ts";
import type { WireMessage } from "../../shared/wire.ts";

type Row = Pick<WireMessage, "role" | "kind" | "text" | "peerAsk" | "roomRequest" | "turnTerminal">;

const QUESTION = /\?(?=[\s*_`"')\]]|$)/;
const ASKS_FOR_SOMETHING = /\b(?:please|let me know|i need you|you(?:'ll| will)? (?:need|have) to|needs? your)\b/i;
const REQUEST = /^\s*(?:can|could|would|will) (?:you|u)\b/i;

function namesOf(person: string | undefined): string[] {
  const full = person?.trim();
  return full ? [...new Set([full, full.split(/\s+/)[0]!])] : [];
}

function addresses(words: string, name: string): boolean {
  const literal = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const opening = new RegExp(`^\\s*(?:\\*\\*)?(?:(?:hi|hey|hello)[ ,]+)?(?:@${literal}(?![\\p{L}\\p{N}_-])|${literal}(?:\\s*[,:\\u2014]|\\s+-\\s))`, "iu");
  return words.split("\n").some((line) => opening.test(line));
}

function questionStillOpen(rows: readonly Row[]): boolean {
  const asked = rows.findLastIndex((row) => row.role === "user" && !row.peerAsk);
  const text = asked < 0 ? "" : rows[asked]!.text ?? "";
  if (!QUESTION.test(text) || REQUEST.test(text)) return false;
  return !rows.slice(asked + 1).some((row) => row.role === "bot" && row.kind === "text" && row.turnTerminal);
}

export function mayFoldAnswer(rows: readonly Row[], requestIds: readonly string[], words: string, person: string | undefined): boolean {
  if (!requestIds.length || requestIds.some((id) => personInRequest(rows, id)) || questionStillOpen(rows)) return false;
  if (QUESTION.test(words) || ASKS_FOR_SOMETHING.test(words)) return false;
  const names = namesOf(person);
  return (names.length ? names : [undefined]).every((name) => personAsk(words, name) === null)
    && !names.some((name) => addresses(words, name));
}
