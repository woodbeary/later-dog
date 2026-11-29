import { writeFileAtomic } from "../atomic.ts";

export const MESSAGES_CARRY_FILE = "messages-carry.json";

export interface MessagesCarryNote {
  objectsHoldEveryChat: boolean;
  unsendableAt: number | null;
}

export function messagesCarryNoter(file: string, now: () => number = Date.now) {
  const note: MessagesCarryNote = { objectsHoldEveryChat: false, unsendableAt: null };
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
      write();
    },
    start(every: boolean): void {
      note.objectsHoldEveryChat = every;
      note.unsendableAt = now();
      write();
    },
  };
}
