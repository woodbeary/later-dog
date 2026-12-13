export interface AskLine {
  id: string;
  role: string;
  kind?: string;
  text?: string;
  peerAsk?: unknown;
  roomRequest?: { phase?: string };
  from?: unknown;
  webhookPost?: boolean;
  ownersRoutine?: boolean;
}

export interface NamedDog {
  id: string;
  name: string;
}

export const UNASKED_CROSS_DOG_READ =
  "The person has not asked for that. Read another dog's chats or notes only when the person's message asks you to, by naming that dog or asking about their dogs; otherwise use this chat, your own memory and your own past chats.";

const DOGS_IN_GENERAL = /(?<![\p{L}\p{N}_])(?:dogs|other dog|every dog|each dog|any dog|teammates?)(?![\p{L}\p{N}_])/iu;
const WORD_CHARACTER = /[\p{L}\p{N}_]/u;

export function personLine(line: AskLine): boolean {
  if (line.role !== "user" || (line.kind ?? "text") !== "text") return false;
  return !line.peerAsk && !line.roomRequest && !line.from && !line.webhookPost && line.ownersRoutine !== false;
}

function dogRequest(line: AskLine): boolean {
  return Boolean(line.peerAsk) || line.roomRequest?.phase === "request";
}

export function roomRoundWords(path: readonly AskLine[]): string[] {
  let at = path.length - 1;
  while (at >= 0 && !personLine(path[at]!)) {
    if (dogRequest(path[at]!)) return [];
    at -= 1;
  }
  const words: string[] = [];
  for (; at >= 0 && personLine(path[at]!); at -= 1) words.unshift(path[at]!.text ?? "");
  return words;
}

export function personWordsSince(path: readonly AskLine[], requestId: string | undefined): string[] {
  if (!requestId) return [];
  const at = path.findIndex((line) => line.id === requestId);
  if (at < 0) return [];
  return path.slice(at).filter(personLine).map((line) => line.text ?? "");
}

function hasWord(text: string, word: string): boolean {
  const haystack = text.toLowerCase();
  const needle = word.toLowerCase();
  for (let at = haystack.indexOf(needle); at >= 0; at = haystack.indexOf(needle, at + 1)) {
    const before = haystack[at - 1];
    const after = haystack[at + needle.length];
    if ((before === undefined || !WORD_CHARACTER.test(before)) && (after === undefined || !WORD_CHARACTER.test(after))) return true;
  }
  return false;
}

export function namesDog(text: string, dog: NamedDog): boolean {
  const name = dog.name.trim();
  const short = name.replace(/\s*\([^)]*\)\s*$/u, "").trim();
  return [name, short, dog.id].some((word) => word.length > 0 && hasWord(text, word));
}

export function askedToRead(words: readonly string[], dogs: readonly NamedDog[] | "all"): boolean {
  if (words.some((text) => DOGS_IN_GENERAL.test(text))) return true;
  if (dogs === "all") return false;
  return dogs.some((dog) => words.some((text) => namesDog(text, dog)));
}
