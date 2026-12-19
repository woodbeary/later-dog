import type { HomeUpdate } from "../laterdog/home-update.ts";
import { homeLogReader } from "./home-log.ts";
import { PASS, type RouteHandler } from "./table.ts";

export const HOME_UPDATE_PATH = "/api/home/update";
export const HOME_UPDATE_RESTART_PATH = "/api/home/update/restart";

export interface HomeUpdateRouteDeps {
  update(): HomeUpdate | null;
  working(): string[];
}

export function createHomeUpdateRoutes(deps: HomeUpdateRouteDeps): RouteHandler {
  return async ({ res, path, method, auth, json }) => {
    if (path !== HOME_UPDATE_PATH && path !== HOME_UPDATE_RESTART_PATH) return PASS;
    res.setHeader("cache-control", "no-store");
    const update = deps.update();
    if (path === HOME_UPDATE_PATH) {
      if (method !== "GET") return json(res, 405, { error: "GET only" });
      if (!update || !homeLogReader(auth)) return json(res, 200, { waiting: false, restarting: false, working: [] });
      return json(res, 200, { ...update.view(), working: deps.working() });
    }
    if (method !== "POST") return json(res, 405, { error: "POST only" });
    if (!update) return json(res, 404, { error: "This later.dog takes its updates with the app." });
    if (!homeLogReader(auth)) return json(res, 403, { error: "Only the owner can restart this home." });
    const asked = update.restart(deps.working().length);
    return asked.ok ? json(res, 202, { restarting: true }) : json(res, 409, { error: "No update is waiting." });
  };
}
