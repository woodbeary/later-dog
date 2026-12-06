import { siteIconHost, type SiteIcon, type SiteIconResolver } from "../laterdog/site-icon.ts";
import { PASS, type RouteHandler } from "./table.ts";

export const SITE_ICON_PATH = "/api/site-icon";

const APP_SLUG = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const FOUND_SECONDS = 86_400;
const MISSING_SECONDS = 600;

export interface SiteIconApp {
  logo: string | null;
  domain: string | null;
}

export interface SiteIconRouteDeps {
  icons: Pick<SiteIconResolver, "forHost" | "forImage">;
  app(slug: string): Promise<SiteIconApp | null>;
}

async function appIcon(deps: SiteIconRouteDeps, slug: string): Promise<SiteIcon | null> {
  const app = await deps.app(slug);
  if (!app) return null;
  const logo = app.logo ? await deps.icons.forImage(app.logo) : null;
  if (logo) return logo;
  const host = siteIconHost(app.domain);
  return host ? deps.icons.forHost(host) : null;
}

async function iconFor(deps: SiteIconRouteDeps, url: URL): Promise<SiteIcon | null> {
  const slug = url.searchParams.get("app");
  if (slug) return APP_SLUG.test(slug) ? appIcon(deps, slug.toLowerCase()) : null;
  const host = siteIconHost(url.searchParams.get("host"));
  return host ? deps.icons.forHost(host) : null;
}

export function createSiteIconRoutes(deps: SiteIconRouteDeps): RouteHandler {
  return async ({ res, url, path, method, json }) => {
    if (path !== SITE_ICON_PATH) return PASS;
    if (method !== "GET") return json(res, 405, { error: "site icons are read with GET" });
    const icon = await iconFor(deps, url).catch(() => null);
    res.setHeader("cache-control", `private, max-age=${icon ? FOUND_SECONDS : MISSING_SECONDS}`);
    return json(res, 200, { icon });
  };
}
