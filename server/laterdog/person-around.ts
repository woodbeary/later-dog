export const PERSON_AWAY_MS = 20 * 60_000;
const SHORTEST_AWAY_MS = 1_000;

export function personAwayMs(asked: string | undefined): number {
  const ms = Number(asked);
  return Number.isInteger(ms) && ms >= SHORTEST_AWAY_MS ? ms : PERSON_AWAY_MS;
}

export interface PersonAround {
  heard(): void;
  around(): boolean;
}

export function createPersonAround(options: { now?: () => number; awayMs?: number } = {}): PersonAround {
  const now = options.now ?? Date.now;
  const awayMs = options.awayMs ?? PERSON_AWAY_MS;
  let lastHeardAt = now();
  return {
    heard() {
      lastHeardAt = now();
    },
    around() {
      return now() - lastHeardAt < awayMs;
    },
  };
}
