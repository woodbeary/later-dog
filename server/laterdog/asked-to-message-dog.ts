import { askedToRead, namesDog, personLine, type AskLine, type NamedDog } from "./asked-to-read-dogs.ts";

export interface MessageAsk {
  path: readonly AskLine[];
  turnWords: readonly string[];
  dog: NamedDog;
}

function wroteHere(line: AskLine, dog: NamedDog): boolean {
  const ask = line.peerAsk;
  return typeof ask === "object" && ask !== null && (ask as { botId?: unknown }).botId === dog.id;
}

export function askedToMessage({ path, turnWords, dog }: MessageAsk): boolean {
  if (askedToRead(turnWords, [dog])) return true;
  return path.some((line) => wroteHere(line, dog) || (personLine(line) && namesDog(line.text ?? "", dog)));
}

export function unaskedMessageText(names: readonly string[]): string {
  const who = names.length === 1 ? names[0]! : `${names.slice(0, -1).join(", ")} and ${names.at(-1)!}`;
  return `Nothing was sent. The person has not brought ${who} into this chat. Message another dog only when the person named that dog here or asked you to work with their dogs; otherwise do the work yourself, or ask the person whether to bring ${names.length === 1 ? "that dog" : "those dogs"} in.`;
}
