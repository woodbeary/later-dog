import { readFile } from "node:fs/promises";
import { join } from "node:path";

export const MESSAGES_CARRY_FILE = "messages-carry.json";

export async function readCarryNote(healthDir) {
  try {
    const note = JSON.parse(await readFile(join(healthDir, MESSAGES_CARRY_FILE), "utf8"));
    return note && typeof note === "object" ? note : null;
  } catch {
    return null;
  }
}

export function mayCarryMessages({ note, savedFrom, entry, serverTakesMessagesLater }) {
  if (!note || note.objectsHoldEveryChat !== true || !serverTakesMessagesLater) return false;
  if (!entry || entry.type !== "file" || typeof savedFrom !== "number") return false;
  const unsendableAt = note.unsendableAt ?? null;
  return unsendableAt === null || (typeof unsendableAt === "number" && unsendableAt < savedFrom);
}

export function excludingAlso(exclude, path) {
  return Object.assign((candidate) => candidate === path || Boolean(exclude?.(candidate)), { paths: [...(exclude?.paths ?? []), path] });
}
