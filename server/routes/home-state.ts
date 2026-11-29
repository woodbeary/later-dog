import { fromLocalTools } from "../request-auth.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface HomeStateRouteDeps {
  status(): Record<string, unknown>;
  moveBack(): Record<string, unknown>;
  audit(): Record<string, unknown>;
}

export function createHomeStateRoutes(deps: HomeStateRouteDeps): RouteHandler {
  return async ({ res, path, method, auth, json }) => {
    if (path !== "/api/home-state" && path !== "/api/home-state/move-back" && path !== "/api/home-state/audit") return PASS;
    if (!auth.scopes.includes("admin") || fromLocalTools(auth)) return json(res, 403, { error: "Only the owner can see or move the home's state database." });
    if (path === "/api/home-state") {
      if (method !== "GET") return json(res, 405, { error: "method_not_allowed" });
      return json(res, 200, deps.status());
    }
    if (method !== "POST") return json(res, 405, { error: "method_not_allowed" });
    if (path === "/api/home-state/audit") return json(res, 202, deps.audit());
    try {
      return json(res, 200, deps.moveBack());
    } catch (error) {
      return json(res, (error as { status?: number }).status ?? 500, { error: (error as Error).message });
    }
  };
}
