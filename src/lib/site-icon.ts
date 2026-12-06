import { useEffect, useState } from "react";

import { api } from "@/lib/api";

export type SiteIconKind = "full" | "mark";

export interface SiteIconImage {
  src: string;
  kind: SiteIconKind;
  size: number;
}

export type SiteIconFor = { host: string } | { app: string };

const SMALL_MARK_PX = 48;
const WAIT_MS = 20_000;

const asked = new Map<string, Promise<SiteIconImage | null>>();
const answered = new Map<string, SiteIconImage | null>();

export function siteHost(input: string | null | undefined): string | null {
  const text = input?.trim();
  if (!text) return null;
  try {
    const host = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`).hostname.toLowerCase().replace(/^www\./, "");
    return host.includes(".") ? host : null;
  } catch {
    return null;
  }
}

export function siteIconQuery(target: SiteIconFor | null | undefined): string | null {
  if (!target) return null;
  if ("app" in target) return target.app.trim() ? `app=${encodeURIComponent(target.app.trim().toLowerCase())}` : null;
  const host = siteHost(target.host);
  return host ? `host=${encodeURIComponent(host)}` : null;
}

export function shownSiteIcon(value: unknown): SiteIconImage | null {
  if (!value || typeof value !== "object") return null;
  const { src, kind, size } = value as Record<string, unknown>;
  if (typeof src !== "string" || !src.startsWith("data:image/")) return null;
  if (kind !== "full" && kind !== "mark") return null;
  return { src, kind, size: typeof size === "number" && size > 0 ? size : SMALL_MARK_PX };
}

export function markScale(icon: Pick<SiteIconImage, "size">): number {
  return icon.size <= SMALL_MARK_PX ? 0.5 : 0.62;
}

function askHome(query: string): Promise<SiteIconImage | null> {
  const known = asked.get(query);
  if (known) return known;
  const asking = api<{ icon?: unknown }>(`/api/site-icon?${query}`, { timeoutMs: WAIT_MS })
    .then((answer) => {
      const icon = shownSiteIcon(answer?.icon);
      answered.set(query, icon);
      return icon;
    })
    .catch(() => {
      asked.delete(query);
      return null;
    });
  asked.set(query, asking);
  return asking;
}

export function knownSiteIcon(target: SiteIconFor | null | undefined): SiteIconImage | null | undefined {
  const query = siteIconQuery(target);
  return query ? answered.get(query) : null;
}

export function useSiteIcon(target: SiteIconFor | null | undefined): { icon: SiteIconImage | null; late: boolean } {
  const query = siteIconQuery(target);
  const [state, setState] = useState(() => ({ query, icon: query ? answered.get(query) ?? null : null, late: false }));
  useEffect(() => {
    if (!query) {
      setState({ query, icon: null, late: false });
      return;
    }
    const known = answered.get(query);
    if (known !== undefined) {
      setState((current) => current.query === query && current.icon === known ? current : { query, icon: known, late: false });
      return;
    }
    let live = true;
    void askHome(query).then((icon) => {
      if (live) setState({ query, icon, late: true });
    });
    return () => {
      live = false;
    };
  }, [query]);
  return state.query === query ? { icon: state.icon, late: state.late } : { icon: query ? answered.get(query) ?? null : null, late: false };
}
