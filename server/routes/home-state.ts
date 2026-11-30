import { fromLocalTools } from "../request-auth.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface HomeStateRouteDeps {
  status(): Record<string, unknown>;
  moveBack(): Record<string, unknown>;
  audit(): Record<string, unknown>;
  messagesSaves(save: boolean | undefined): Record<string, unknown>;
}

export function createHomeStateRoutes(deps: HomeStateRouteDeps): RouteHandler {
  return async ({ req, res, path, method, auth, json, readBody }) => {
    if (path !== "/api/home-state" && path !== "/api/home-state/move-back" && path !== "/api/home-state/audit" && path !== "/api/home-state/messages-saves") return PASS;
    if (!auth.scopes.includes("admin") || fromLocalTools(auth)) return json(res, 403, { error: "Only the owner can see or move the home's state database." });
    if (path === "/api/home-state") {
      if (method !== "GET") return json(res, 405, { error: "method_not_allowed" });
      return json(res, 200, deps.status());
    }
    if (path === "/api/home-state/messages-saves") {
      if (method === "GET") return json(res, 200, deps.messagesSaves(undefined));
      if (method !== "PUT") return json(res, 405, { error: "method_not_allowed" });
      const body = await readBody(req) as { save?: unknown } | null;
      if (typeof body?.save !== "boolean") return json(res, 400, { error: "Send save: true to keep copying messages.db in each save, or false to let the chat objects be the record." });
      return json(res, 200, deps.messagesSaves(body.save));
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
