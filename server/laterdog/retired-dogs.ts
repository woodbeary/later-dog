import { lstatSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { writeFileAtomic } from "../atomic.ts";

const DOG = /^[\w-]{1,128}$/;
const FILE_LIMIT = 4 * 1024 * 1024;
export const RETIRED_DOGS_KEPT = 5000;
export const RETIRED_DOGS_FILE = "dog-retirements.json";

export type RetirementStep = "folders" | "box" | "computer";

export interface DogRetirement {
  folders: string[];
  box: boolean;
  claimedAt: number;
  done?: number;
  steps?: Partial<Record<RetirementStep, number>>;
  tries?: number;
  problem?: string;
}

export type RetiredDogs = Record<string, DogRetirement>;

export class DogGone extends Error {
  readonly code = "EDOGGONE";
  readonly botId: string;
  constructor(botId: string) {
    super("This dog was deleted, so no computer is opened for it.");
    this.botId = botId;
  }
}

export function readRetiredDogs(file: string): RetiredDogs {
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > FILE_LIMIT) return {};
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { dogs?: unknown };
    if (!parsed.dogs || typeof parsed.dogs !== "object") return {};
    const dogs: RetiredDogs = {};
    for (const [id, value] of Object.entries(parsed.dogs as Record<string, unknown>)) {
      if (!DOG.test(id) || !value || typeof value !== "object") continue;
      const entry = value as DogRetirement;
      dogs[id] = { ...entry, folders: Array.isArray(entry.folders) ? entry.folders.filter((folder) => typeof folder === "string") : [], box: entry.box === true };
    }
    return dogs;
  } catch {
    return {};
  }
}

export function writeRetiredDogs(file: string, dogs: RetiredDogs): void {
  const ids = Object.keys(dogs);
  const kept = ids.length <= RETIRED_DOGS_KEPT ? dogs : Object.fromEntries(
    Object.entries(dogs).sort(([, a], [, b]) => (b.done ?? Infinity) - (a.done ?? Infinity) || b.claimedAt - a.claimedAt).slice(0, RETIRED_DOGS_KEPT),
  );
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileAtomic(file, `${JSON.stringify({ version: 1, dogs: kept })}\n`, { mode: 0o600 });
}

export function changeRetiredDog(file: string, botId: string, change: (current: DogRetirement | undefined) => DogRetirement | undefined): DogRetirement | undefined {
  const dogs = readRetiredDogs(file);
  const next = change(dogs[botId]);
  if (next) dogs[botId] = next;
  else delete dogs[botId];
  writeRetiredDogs(file, dogs);
  return next;
}

let retiredFile: string | undefined;
let retiredSeen: { stamp: string; ids: Set<string> } | undefined;

export function useRetiredDogs(file: string | undefined): void {
  retiredFile = file;
  retiredSeen = undefined;
}

export function retiredDog(botId: string): boolean {
  if (!retiredFile || !DOG.test(botId)) return false;
  let stamp = "none";
  try { const stat = statSync(retiredFile); stamp = `${stat.mtimeMs}:${stat.size}:${stat.ino}`; } catch {}
  if (retiredSeen?.stamp !== stamp) retiredSeen = { stamp, ids: stamp === "none" ? new Set() : new Set(Object.keys(readRetiredDogs(retiredFile))) };
  return retiredSeen.ids.has(botId);
}

export function refuseRetiredDog(botId: string): void {
  if (retiredDog(botId)) throw new DogGone(botId);
}
