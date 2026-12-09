import type { InternalRouteHandler } from "../routes/internal.ts";
import { PASS } from "../routes/table.ts";
import type { BotRecord } from "../store.ts";
import { computersConnection, computersKey } from "./cloud-computers.ts";
import { homePlaceHeaders } from "./home-place-header.ts";

export const SHARE_LOGIN_PATH = "/api/internal/share-login";
export const BOX_TOOLS_PATH = "/api/internal/box-tools";
const SITE = /^(?=.{4,253}$)(?!-)[a-z0-9-]{1,63}(?:\.(?!-)[a-z0-9-]{1,63})+$/;
const PACKAGE = /^(?:@[a-z0-9-]{1,60}\/)?[a-z0-9][a-z0-9._+-]{0,80}$/;
const MANAGERS = ["apt", "npm"] as const;
const SHARE_TIMEOUT_MS = 330_000;
const INSTALL_TIMEOUT_MS = 900_000;

export type BoxCall = (path: string, body: unknown, timeoutMs: number) => Promise<{ status: number; body: Record<string, unknown> }>;

export interface BoxSharedDeps {
  active(capability: unknown): boolean;
  screenOnBox(dog: string): boolean;
  workOnBox(dog: string): boolean;
  ask(sender: BotRecord, threadId: string, site: string, signal: AbortSignal): Promise<string | null>;
  call?: BoxCall;
}

export function siteOf(value: unknown): string | null {
  if (typeof value !== "string") return null;
  let site = value.trim().toLowerCase();
  if (/^https?:\/\//.test(site)) {
    try { site = new URL(site).hostname; } catch { return null; }
  }
  site = site.replace(/^www\./, "");
  return SITE.test(site) ? site : null;
}

export function shareQuestion(dog: string, site: string): string {
  return `${dog} wants to share its sign-in to ${site} with your other dogs on the box: their browsers get ${site}'s cookies from ${dog}'s browser, and nothing else of ${dog}'s. Anyone of them can then act on ${site} as you.`;
}

export const boxCall: BoxCall = async (path, body, timeoutMs) => {
  const connection = computersConnection();
  if (!connection) return { status: 503, body: { error: { message: "later.dog's own cloud computers are not set up on this installation" } } };
  const response = await fetch(`${connection.api}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${computersKey(connection)}`, ...homePlaceHeaders() },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  let parsed: Record<string, unknown> = {};
  try { parsed = (await response.json()) as Record<string, unknown>; } catch {}
  return { status: response.status, body: parsed };
};

function failure(answer: { status: number; body: Record<string, unknown> }, fallback: string): string {
  const error = answer.body.error;
  const message = error && typeof error === "object" ? (error as { message?: unknown }).message : undefined;
  return typeof message === "string" && message ? message : `${fallback} (the box answered ${answer.status}).`;
}

export function createBoxSharedRoutes(deps: BoxSharedDeps): InternalRouteHandler {
  const call = deps.call ?? boxCall;
  return async ({ req, res, path, method, json, readBody, capability, sender, threadId }) => {
    if ((path !== SHARE_LOGIN_PATH && path !== BOX_TOOLS_PATH) || method !== "POST") return PASS;
    if (!deps.active(capability)) return json(res, 401, { error: "the internal turn capability has expired" });
    if (!deps.screenOnBox(sender.id)) return json(res, 409, { error: "This dog's browser is not on the personal box, so there is nothing to share there." });
    if (path === BOX_TOOLS_PATH && !deps.workOnBox(sender.id)) return json(res, 409, { error: "This dog's commands run on its own computer, not the personal box, so install tools there instead." });
    const body = await readBody();
    if (path === BOX_TOOLS_PATH) {
      const manager = body?.manager;
      const packages = body?.packages;
      if (!MANAGERS.includes(manager)) return json(res, 400, { error: `manager is ${MANAGERS.join(" or ")}.` });
      if (!Array.isArray(packages) || packages.length < 1 || packages.length > 10 || !packages.every((name: unknown) => typeof name === "string" && PACKAGE.test(name))) {
        return json(res, 400, { error: "packages is a list of one to ten package names." });
      }
      const answer = await call("/box/shared/tools", { manager, packages }, INSTALL_TIMEOUT_MS);
      if (answer.status !== 200 || answer.body.error) return json(res, 200, { text: failure(answer, "The shared tools were not installed"), isError: true });
      return json(res, 200, { text: `Installed once for every dog on the box, read-only to all of them and on their PATH: ${packages.join(", ")}.` });
    }
    const site = siteOf(body?.site);
    if (!site) return json(res, 400, { error: "site is one site's domain, for example github.com." });
    const caller = new AbortController();
    req.once("close", () => { if (!res.writableEnded) caller.abort(); });
    const refused = await deps.ask(sender, threadId, site, caller.signal);
    if (caller.signal.aborted) return;
    if (refused) return json(res, 200, { text: refused, isError: true });
    const answer = await call(`/box/desktops/${encodeURIComponent(sender.id)}/share-login`, { site }, SHARE_TIMEOUT_MS);
    if (answer.status !== 200) return json(res, 200, { text: failure(answer, `${site} was not shared`), isError: true });
    const dogs = Number(answer.body.dogs) || 0;
    return json(res, 200, { text: `Shared your ${site} sign-in with ${dogs} other dog${dogs === 1 ? "" : "s"} on the box. Dogs that join the box later get it when their browser first opens. Their open desktops were closed so the sign-in takes; they reopen on next use.` });
  };
}
