import { useEffect } from "react";

import { isOwnerOrAdmin, readSessionState } from "./session";

export interface HomeTimeZone {
  timeZone: string;
  saved: string | null;
}

const ROUTE = "/api/time-zone";

export function deviceTimeZone(): string | null {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || null;
  } catch {
    return null;
  }
}

export function zoneLabel(zone: string): string {
  return zone.split("/").map((part) => part.replaceAll("_", " ")).join(" / ");
}

function homeTimeZoneFrom(body: unknown): HomeTimeZone | null {
  const record = Object(body) as { timeZone?: unknown; saved?: unknown };
  if (typeof record.timeZone !== "string" || !record.timeZone) return null;
  return { timeZone: record.timeZone, saved: typeof record.saved === "string" && record.saved ? record.saved : null };
}

export async function readHomeTimeZone(fetchImpl: typeof fetch = fetch): Promise<HomeTimeZone | null> {
  const res = await fetchImpl(ROUTE, { credentials: "same-origin" });
  if (!res.ok) return null;
  return homeTimeZoneFrom(await res.json().catch(() => null));
}

export async function syncHomeTimeZone(zone: string | null, fetchImpl: typeof fetch = fetch): Promise<HomeTimeZone | null> {
  if (!zone) return null;
  const home = await readHomeTimeZone(fetchImpl);
  if (!home || home.saved === zone) return home;
  const res = await fetchImpl(ROUTE, {
    method: "PUT",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ timeZone: zone }),
  });
  if (!res.ok) return home;
  return homeTimeZoneFrom(await res.json().catch(() => null)) ?? home;
}

export function useTimeZoneSync(connection: string | null): void {
  useEffect(() => {
    if (!connection) return;
    let synced: string | null = null;
    let busy = false;
    let alive = true;
    const sync = () => {
      const zone = deviceTimeZone();
      if (!zone || zone === synced || busy) return;
      busy = true;
      void readSessionState()
        .then((session) => isOwnerOrAdmin(session) ? syncHomeTimeZone(zone) : null)
        .then((home) => { if (alive && home?.saved === zone) synced = zone; })
        .catch(() => {})
        .finally(() => { busy = false; });
    };
    sync();
    const onVisible = () => { if (document.visibilityState === "visible") sync(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      alive = false;
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [connection]);
}
