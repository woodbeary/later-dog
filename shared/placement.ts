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

export function placedObjectById<Id, Stub>(namespace: PlacedNamespace<Id, Stub>, id: string): Stub {
  return namespace.get(namespace.idFromString(id), { locationHint: DURABLE_OBJECT_REGION });
}

export function objectIdFor(namespace: { idFromName(name: string): { toString(): string } }, name: string): string {
  return namespace.idFromName(name).toString();
}

export function coloFromTrace(trace: string): string | null {
  return /^colo=([A-Z]{3})$/m.exec(trace)?.[1] ?? null;
}

export async function placementLine(kind: string, id: string, fetcher: typeof fetch = fetch): Promise<string> {
  let colo: string | null = null;
  try {
    const response = await fetcher(TRACE_URL, { signal: AbortSignal.timeout(5_000) });
    colo = response.ok ? coloFromTrace(await response.text()) : null;
  } catch {
    colo = null;
  }
  return `laterdog placement: ${kind} ${id} colo=${colo ?? "unknown"} hint=${DURABLE_OBJECT_REGION}`;
}

export function inWorkersRuntime(): boolean {
  return typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers";
}

export function reportPlacement(ctx: { waitUntil?(promise: Promise<unknown>): void; id?: { toString(): string } }, kind: string): void {
  if (!inWorkersRuntime() || !ctx.waitUntil || !ctx.id) return;
  ctx.waitUntil(placementLine(kind, ctx.id.toString()).then((line) => console.log(line)));
}
