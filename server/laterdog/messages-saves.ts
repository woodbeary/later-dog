import { existsSync, readFileSync } from "node:fs";
import { writeFileAtomic } from "../atomic.ts";

export const MESSAGES_SAVES_FILE = "messages-saves.json";

export interface MessagesSaves {
  save: boolean;
  changedAt: number | null;
}

export function readMessagesSaves(file: string): MessagesSaves {
  if (!existsSync(file)) return { save: true, changedAt: null };
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as { save?: unknown; changedAt?: unknown };
    return { save: raw.save !== false, changedAt: typeof raw.changedAt === "number" ? raw.changedAt : null };
  } catch {
    return { save: true, changedAt: null };
  }
}

export function writeMessagesSaves(file: string, save: boolean, now: () => number = Date.now): MessagesSaves {
  const next = { save, changedAt: now() };
  writeFileAtomic(file, `${JSON.stringify(next)}\n`, { mode: 0o600 });
  return next;
}
