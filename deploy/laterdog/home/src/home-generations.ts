import { cloudHomeAccounts } from "./home-routing.ts";
import { onTheCoast } from "../../../../shared/placement.ts";

export const FIRST_GENERATION = 0;
export const MOST_GENERATIONS = 8;
const HIGHEST_GENERATION = 999;

export interface GenerationSettings {
  HOME_GENERATIONS?: string;
  CLOUD_HOME_ACCOUNTS?: string;
}

export interface GenerationMemory {
  accountId: string;
  generation?: number;
  handedTo?: number;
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

export function routedGeneration(env: GenerationSettings, accountId: string, callerColo: string | null | undefined): number {
  const generations = homeGenerations(env, accountId);
  return (onTheCoast(callerColo) ? generations.at(-1) : generations[0]) ?? FIRST_GENERATION;
}

export function formerGenerations(env: GenerationSettings, record: GenerationMemory): number[] {
  const own = record.generation ?? FIRST_GENERATION;
  const listed = homeGenerations(env, record.accountId);
  const at = listed.indexOf(own);
  const earlier = at > 0 ? listed.slice(0, at) : [];
  const successor = record.handedTo === undefined ? [] : [record.handedTo];
  return [...new Set([...earlier, ...successor])].filter((generation) => generation !== own);
}

export function cloudHomeName(machineId: string, generation: number): string {
  return generation === FIRST_GENERATION ? machineId : `${machineId}/generation-${generation}`;
}
