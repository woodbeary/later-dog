export const DURABLE_OBJECT_REGION = "wnam";

export const CONTAINER_REGIONS = ["WNAM"] as const;

const TRACE_URL = "https://www.cloudflare.com/cdn-cgi/trace";

export type PlacedNamespace<Id, Stub> = {
  idFromName(name: string): Id;
  idFromString(id: string): Id;
  get(id: Id, options?: { locationHint?: typeof DURABLE_OBJECT_REGION }): Stub;
};

export function placedObject<Id, Stub>(namespace: PlacedNamespace<Id, Stub>, name: string): Stub {
  return namespace.get(namespace.idFromName(name), { locationHint: DURABLE_OBJECT_REGION });
}

export const COAST_COLOS: ReadonlySet<string> = new Set(["LAX", "SJC", "SFO", "SMF", "SAN", "PDX", "SEA"]);

export function onTheCoast(colo: string | null | undefined): boolean {
  return typeof colo === "string" && COAST_COLOS.has(colo.toUpperCase());
}

export function placedObjectFrom<Id, Stub>(namespace: PlacedNamespace<Id, Stub>, name: string, callerColo: string | null | undefined): Stub {
  const id = namespace.idFromName(name);
  return onTheCoast(callerColo) ? namespace.get(id) : namespace.get(id, { locationHint: DURABLE_OBJECT_REGION });
}

export function placedObjectById<Id, Stub>(namespace: PlacedNamespace<Id, Stub>, id: string): Stub {
  return namespace.get(namespace.idFromString(id), { locationHint: DURABLE_OBJECT_REGION });
}

export function objectIdFor(namespace: { idFromName(name: string): { toString(): string } }, name: string): string {
  return namespace.idFromName(name).toString();
}

export function coloFromTrace(trace: string): string | null {
  return /^colo=([A-Z]{3})$/m.exec(trace)?.[1] ?? null;
}

export async function traceColo(fetcher: typeof fetch = fetch): Promise<string | null> {
  try {
    const response = await fetcher(TRACE_URL, { signal: AbortSignal.timeout(5_000) });
    return response.ok ? coloFromTrace(await response.text()) : null;
  } catch {
    return null;
  }
}

let isolateColo: Promise<string | null> | null = null;

export function workerColo(fetcher: typeof fetch = fetch): Promise<string | null> {
  if (!inWorkersRuntime()) return Promise.resolve(null);
  isolateColo ??= traceColo(fetcher).then((colo) => {
    if (colo === null) isolateColo = null;
    return colo;
  });
  return isolateColo;
}

export async function placementLine(kind: string, id: string, fetcher: typeof fetch = fetch): Promise<string> {
  const colo = await traceColo(fetcher);
  return `laterdog placement: ${kind} ${id} colo=${colo ?? "unknown"} hint=${DURABLE_OBJECT_REGION}`;
}

export function inWorkersRuntime(): boolean {
  return typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers";
}

export function reportPlacement(ctx: { waitUntil?(promise: Promise<unknown>): void; id?: { toString(): string } }, kind: string): void {
  if (!inWorkersRuntime() || !ctx.waitUntil || !ctx.id) return;
  ctx.waitUntil(placementLine(kind, ctx.id.toString()).then((line) => console.log(line)));
}

export const PLACE_HEADER = "x-laterdog-place";
export const MOST_PLACE_TRIES = 16;
export const PLACE_VERDICT_KEY = "laterdog:place";

export interface PlaceVerdict {
  place: string;
  colo: string | null;
  accepted: boolean;
}

export interface PlaceClaimant {
  claimPlace(place: string | null, last: boolean): Promise<boolean>;
}

export interface VerdictStorage {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
}

export function kvVerdicts(kv: { get<T>(key: string): T | undefined; put<T>(key: string, value: T): void }): VerdictStorage {
  return {
    get: async <T>(key: string) => kv.get<T>(key),
    put: async <T>(key: string, value: T) => kv.put(key, value),
  };
}

export function placeFrom(value: string | null | undefined): string | null {
  const place = value?.trim().toUpperCase() ?? "";
  return /^[A-Z]{3}$/.test(place) ? place : null;
}

export async function judgePlace(storage: VerdictStorage, place: string | null, last: boolean, ownColo: () => Promise<string | null>): Promise<boolean> {
  const colo = place === null ? null : await ownColo();
  const known = await storage.get<PlaceVerdict>(PLACE_VERDICT_KEY);
  if (known) return known.accepted;
  if (place === null) return true;
  const accepted = last || colo === place;
  await storage.put<PlaceVerdict>(PLACE_VERDICT_KEY, { place, colo, accepted });
  return accepted;
}

export async function placeOfPiece(storage: VerdictStorage): Promise<string | null> {
  const known = await storage.get<PlaceVerdict>(PLACE_VERDICT_KEY);
  return known?.accepted ? known.place : null;
}

export function candidateName(name: string, attempt: number): string {
  return attempt === 0 ? name : `${name}~${attempt}`;
}

const resolvedAttempts = new WeakMap<object, Map<string, number>>();

function attempts(namespace: object): Map<string, number> {
  let known = resolvedAttempts.get(namespace);
  if (!known) {
    known = new Map();
    resolvedAttempts.set(namespace, known);
  }
  return known;
}

function candidate<Id, Stub>(namespace: PlacedNamespace<Id, Stub>, name: string, place: string | null, callerColo: string | null): Stub {
  const id = namespace.idFromName(name);
  return place !== null && callerColo === place ? namespace.get(id) : namespace.get(id, { locationHint: DURABLE_OBJECT_REGION });
}

export async function resolvePlaced<Id, Stub extends PlaceClaimant>(
  namespace: PlacedNamespace<Id, Stub>,
  name: string,
  place: string | null,
  callerColo: string | null,
): Promise<{ stub: Stub; attempt: number }> {
  const known = attempts(namespace);
  const cached = known.get(name);
  if (cached !== undefined) return { stub: candidate(namespace, candidateName(name, cached), place, callerColo), attempt: cached };
  for (let attempt = 0; attempt < MOST_PLACE_TRIES; attempt += 1) {
    const stub = candidate(namespace, candidateName(name, attempt), place, callerColo);
    if (await stub.claimPlace(place, attempt === MOST_PLACE_TRIES - 1)) {
      known.set(name, attempt);
      return { stub, attempt };
    }
  }
  throw new Error(`no object for ${name} accepted ${place ?? "any place"}`);
}

export type PlaceInput = string | null | Promise<string | null>;

export function placedBeside<Id, Stub extends PlaceClaimant>(
  namespace: PlacedNamespace<Id, Stub>,
  name: string,
  place: PlaceInput,
  callerColo: () => Promise<string | null>,
): Stub {
  let resolving: Promise<Stub> | null = null;
  const resolved = (): Promise<Stub> => {
    resolving ??= Promise.all([place, callerColo()])
      .then(([at, colo]) => resolvePlaced(namespace, name, at, colo))
      .then(({ stub }) => stub)
      .catch((error: unknown) => {
        resolving = null;
        throw error;
      });
    return resolving;
  };
  return new Proxy({} as Stub, {
    get(_, property) {
      if (property === "then") return undefined;
      return (...args: unknown[]) =>
        resolved().then((stub) => (stub as unknown as Record<PropertyKey, (...inner: unknown[]) => unknown>)[property]!(...args));
    },
  });
}
