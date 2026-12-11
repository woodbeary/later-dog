import { z } from "zod";
import type { EgressView } from "../laterdog/mac-egress-settings.ts";
import type { RequestAuth } from "../request-auth.ts";
import { PASS, type RouteHandler } from "./table.ts";

export { egressSetting } from "../laterdog/mac-egress-settings.ts";

export const EGRESS_HELP = "Send on: true to let dogs' web traffic leave through your Mac while it is online, or on: false to keep it in later.dog Cloud.";
export const EGRESS_OWNER_ONLY = "Only the owner can choose where dogs' web traffic leaves from.";

const update = z.object({ on: z.boolean() }).strict();

export interface EgressRouteDeps {
  cloudHome: boolean;
  mayChange(auth: RequestAuth): boolean;
  save(on: boolean): void;
  view(): EgressView;
}

export function createEgressRoutes(deps: EgressRouteDeps): RouteHandler {
  return async ({ req, res, path, method, auth, json, readBody }) => {
    if (path !== "/api/egress" || !deps.cloudHome || (method !== "GET" && method !== "PUT")) return PASS;
    res.setHeader("cache-control", "no-store");
    if (method === "PUT") {
      if (!deps.mayChange(auth)) return json(res, 403, { error: EGRESS_OWNER_ONLY });
      const parsed = update.safeParse(await readBody(req, 4_000));
      if (!parsed.success) return json(res, 400, { error: EGRESS_HELP });
      deps.save(parsed.data.on);
    }
    return json(res, 200, deps.view());
  };
}
