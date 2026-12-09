import { PLACE_HEADER, placeFrom } from "../../../../shared/placement.ts";

export const HOME_PLACE_ENV = "LATERDOG_HOME_PLACE";
const UNPLACED_KEPT_MS = 10 * 60_000;
const MOST_KNOWN_HOMES = 10_000;

export interface NewHomeEvidence {
  formerIdentities: Promise<unknown[]>;
  savedFiles: () => Promise<boolean>;
  colo: () => Promise<string | null>;
}

export async function newHomePlace(evidence: NewHomeEvidence): Promise<string | undefined> {
  if ((await evidence.formerIdentities).some((identity) => identity !== null && identity !== undefined)) return undefined;
  if (await evidence.savedFiles()) return undefined;
  return placeFrom(await evidence.colo()) ?? undefined;
}

const knownPlaces = new Map<string, { place: Promise<string | null>; until: number }>();

export function homePlace(machineId: string, ask: () => Promise<string | null>, now = Date.now()): Promise<string | null> {
  const known = knownPlaces.get(machineId);
  if (known && known.until > now) return known.place;
  if (knownPlaces.size >= MOST_KNOWN_HOMES) knownPlaces.clear();
  const entry = { place: Promise.resolve<string | null>(null), until: Infinity };
  entry.place = ask().then(
    (place) => {
      const placed = placeFrom(place);
      if (placed === null) entry.until = now + UNPLACED_KEPT_MS;
      return placed;
    },
    () => {
      knownPlaces.delete(machineId);
      return null;
    },
  );
  knownPlaces.set(machineId, entry);
  return entry.place;
}

export function forgetHomePlaces(): void {
  knownPlaces.clear();
}

export function placedFetcher<F extends Pick<Fetcher, "fetch">>(fetcher: F, place: () => Promise<string | null>): Pick<Fetcher, "fetch"> {
  return {
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const headers = new Headers(request.headers);
      headers.delete(PLACE_HEADER);
      const at = await place();
      if (at) headers.set(PLACE_HEADER, at);
      return fetcher.fetch(new Request(request, { headers }));
    },
  };
}
