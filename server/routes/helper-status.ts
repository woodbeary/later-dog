import { helperReportText, type HelperView } from "../laterdog/helper-report.ts";
import type { InternalRouteHandler } from "./internal.ts";
import { PASS } from "./table.ts";

export const HELPER_STATUS_PATH = "/api/internal/helpers";

export interface HelperStatusRouteDeps {
  active(capability: unknown): boolean;
  helpers(threadId: string, now: number): HelperView[];
  now?: () => number;
}

export function createHelperStatusRoute(deps: HelperStatusRouteDeps): InternalRouteHandler {
  return async ({ res, path, method, json, capability, threadId }) => {
    if (method !== "GET" || path !== HELPER_STATUS_PATH) return PASS;
    if (!deps.active(capability)) return json(res, 401, { error: "the internal turn capability has expired" });
    const now = deps.now?.() ?? Date.now();
    const helpers = deps.helpers(threadId, now);
    return json(res, 200, { helpers, text: helperReportText(helpers, now) });
  };
}
