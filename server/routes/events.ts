import type { IncomingMessage, ServerResponse } from "node:http";
import type { RequestAuth } from "../request-auth.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface EventsRouteDeps {
  attach(req: IncomingMessage, res: ServerResponse, url: URL, auth: RequestAuth): void;
}

export function createEventsRoute(deps: EventsRouteDeps): RouteHandler {
  return async ({ req, res, url, path, method, auth }) => {
    if (method !== "GET" || path !== "/api/events") return PASS;
    deps.attach(req, res, url, auth);
  };
}
