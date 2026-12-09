import { cloudHomeAccounts } from "./home-routing.ts";

export const FIRST_GENERATION = 0;
const MOST_GENERATIONS = 8;
const HIGHEST_GENERATION = 999;

export interface GenerationSettings {
  HOME_GENERATIONS?: string;
  CLOUD_HOME_ACCOUNTS?: string;
}

const parsedSettings = new Map<string, ReadonlyMap<string, readonly number[]>>();

function validGenerations(value: unknown): number[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > MOST_GENERATIONS) return null;
  if (!value.every((entry) => Number.isSafeInteger(entry) && entry >= FIRST_GENERATION && entry <= HIGHEST_GENERATION)) return null;
  return new Set(value).size === value.length ? (value as number[]) : null;
}

function settings(value: string | undefined): ReadonlyMap<string, readonly number[]> {
  const text = (value ?? "").trim();
  const known = parsedSettings.get(text);
  if (known) return known;
  const parsed = new Map<string, readonly number[]>();
  let input: unknown = null;
  try {
    input = text ? JSON.parse(text) : null;
  } catch {
    input = null;
  }
  if (input && typeof input === "object" && !Array.isArray(input)) {
    for (const [accountId, listed] of Object.entries(input)) {
      const generations = validGenerations(listed);
      if (generations) parsed.set(accountId, generations);
    }
  }
  parsedSettings.set(text, parsed);
  return parsed;
}

export function homeGenerations(env: GenerationSettings, accountId: string): readonly number[] {
  if (!cloudHomeAccounts(env.CLOUD_HOME_ACCOUNTS).includes(accountId)) return [FIRST_GENERATION];
  return settings(env.HOME_GENERATIONS).get(accountId) ?? [FIRST_GENERATION];
}

export function frontGeneration(env: GenerationSettings, accountId: string): number {
  return homeGenerations(env, accountId).at(-1) ?? FIRST_GENERATION;
}

export interface GenerationMemory {
  accountId: string;
  generation?: number;
  handedTo?: number[];
}

export function knownGenerations(env: GenerationSettings, record: GenerationMemory): number[] {
  return [...new Set([...homeGenerations(env, record.accountId), ...(record.handedTo ?? [])])];
}

export function otherGenerations(env: GenerationSettings, record: GenerationMemory): number[] {
  const own = record.generation ?? FIRST_GENERATION;
  return knownGenerations(env, record).filter((generation) => generation !== own);
}

export function cloudHomeName(machineId: string, generation: number): string {
  return generation === FIRST_GENERATION ? machineId : `${machineId}/generation-${generation}`;
}
