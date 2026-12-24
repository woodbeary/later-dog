import { LIVE_STATUS_PATH, type LiveStatusPush } from "../laterdog/live-status-push.ts";
import { PASS, type RouteHandler } from "./table.ts";

export function createLiveStatusRoutes(deps: { push: LiveStatusPush }): RouteHandler {
  return async ({ req, res, path, method, json, readBody }) => {
    if (path !== LIVE_STATUS_PATH) return PASS;
    if (method === "GET") return json(res, 200, { ...deps.push.readiness() });
    if (method !== "POST" && method !== "DELETE") return json(res, 405, { error: "method not allowed" });
    const body = (await readBody(req).catch(() => null)) as { kind?: unknown; token?: unknown; botId?: unknown } | null;
    if (method === "DELETE") {
      deps.push.unregister(body?.token);
      return json(res, 200, { ok: true });
    }
    const ok = deps.push.register(body ?? {});
    return json(res, 200, { ok, ...deps.push.readiness() });
  };
}
