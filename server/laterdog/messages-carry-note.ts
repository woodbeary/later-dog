import { existsSync, readFileSync } from "node:fs";
import { writeFileAtomic } from "../atomic.ts";

export const MESSAGES_CARRY_FILE = "messages-carry.json";

export interface MessagesCarryNote {
  objectsHoldEveryChat: boolean;
  unsendableAt: number | null;
  unsendableSince: number | null;
}

function keptSince(file: string): number | null {
  if (!existsSync(file)) return null;
  try {
    const since = (JSON.parse(readFileSync(file, "utf8")) as { unsendableSince?: unknown }).unsendableSince;
    return typeof since === "number" ? since : null;
  } catch {
    return null;
  }
}

export function messagesCarryNoter(file: string, now: () => number = Date.now) {
  const note: MessagesCarryNote = { objectsHoldEveryChat: false, unsendableAt: null, unsendableSince: keptSince(file) };
  const write = () => {
    try {
      writeFileAtomic(file, `${JSON.stringify(note)}\n`, { mode: 0o600 });
    } catch (error) {
      console.warn(`[home-state] could not note whether messages.db can wait: ${(error as Error).message}`);
    }
  };
  return {
    note: () => ({ ...note }),
    objectsHold(every: boolean): void {
      if (note.objectsHoldEveryChat === every) return;
      note.objectsHoldEveryChat = every;
      write();
    },
    unsendable(): void {
      note.unsendableAt = now();
      note.unsendableSince ??= note.unsendableAt;
      write();
    },
    start(every: boolean): void {
      note.objectsHoldEveryChat = every;
      note.unsendableAt = now();
      write();
    },
  };
}
