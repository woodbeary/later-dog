import { MINUTE, type PoolHostRecord } from "./pool-policy";

export const QUIET_MS = 15 * MINUTE;

export function holdsNothing(host: PoolHostRecord): boolean {
  return host.load !== undefined && host.load.warm.length === 0 && host.load.engines === 0 && host.load.busy === 0;
}

export function markQuiet(host: PoolHostRecord, since: number | undefined, now: number): PoolHostRecord {
  if (holdsNothing(host)) return { ...host, emptySince: since ?? now };
  const next = { ...host };
  delete next.emptySince;
  return next;
}

export function quietHosts(hosts: PoolHostRecord[], now: number, arriving: (id: string) => number): string[] {
  return hosts
    .filter((host) => host.state === "ready" && holdsNothing(host) && host.emptySince !== undefined && now - host.emptySince >= QUIET_MS && arriving(host.id) === 0)
    .map((host) => host.id);
}

export function quietLine(id: string, emptyMs: number): string {
  return `laterdog computers: [pool] stop ${id}: no engine on it for ${Math.round(emptyMs / MINUTE)} min; the next chat starts a host again`;
}
