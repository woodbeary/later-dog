export type HomeSpaceLevel = "room" | "tight" | "full";

export type HomeSpaceEviction = "move" | "delete" | "keep";

export interface HomeSpaceArea {
  area: string;
  label: string;
  bytes: number | null;
  budgetBytes: number;
  eviction: HomeSpaceEviction;
}

export interface HomeSpaceDog {
  dogId: string;
  name: string | null;
  bytes: number;
}

export interface HomeSpaceChat {
  threadId: string;
  title: string | null;
  dogName: string | null;
  bytes: number;
  measuredAt: number;
}

export interface HomeSpaceUpkeep {
  at: number;
  reason: string;
  evicted: boolean;
  freedBytes: number;
  levelAfter: HomeSpaceLevel | null;
  failedSteps: number;
}

export interface HomeSpaceReserve {
  bytes: number;
  maxBytes: number;
}

export interface HomeSpaceLastDay {
  refusals: number;
  stops: number;
}

export interface HomeSpaceState {
  at: number;
  level: HomeSpaceLevel;
  totalBytes: number;
  freeBytes: number;
  systemBytes: number;
  ownBytes: number;
  reserve: HomeSpaceReserve;
  workBytes: number;
  allowanceLeft: number;
  tightBelowBytes: number;
  fullAtBytes: number;
  chatQuotaBytes: number;
  areas: HomeSpaceArea[];
  measuredAt: number | null;
  topDogs: HomeSpaceDog[];
  topChats: HomeSpaceChat[];
  lastUpkeep: HomeSpaceUpkeep | null;
  lastDay: HomeSpaceLastDay;
}

export interface HomeSpaceFrame {
  kind: "home.space";
  at: number;
  level: HomeSpaceLevel;
  previous: HomeSpaceLevel;
  allowanceLeft: number;
  workBytes: number;
}

export interface HomeSpaceAnswer {
  space: HomeSpaceState | null;
  cleaning: boolean;
}

export interface HomeSpaceCleanAnswer {
  run: { freedBytes: number } | null;
  running: boolean;
}

export const HOME_SPACE_LEVELS: readonly HomeSpaceLevel[] = ["room", "tight", "full"];

export function isHomeSpaceLevel(value: unknown): value is HomeSpaceLevel {
  return HOME_SPACE_LEVELS.includes(value as HomeSpaceLevel);
}

export function homeSpaceShort(level: HomeSpaceLevel | null | undefined): boolean {
  return level === "tight" || level === "full";
}
