import { fromLocalTools } from "../request-auth.ts";
import type { SearchCompareAsk, SearchCompareReport } from "../laterdog/person-search-compare.ts";
import { PASS, type RouteHandler } from "./table.ts";

export const SEARCH_COMPARE_PATH = "/api/search/compare";

export interface SearchCompareRouteDeps {
  available(): boolean;
  compare(ask: SearchCompareAsk): Promise<SearchCompareReport>;
}

export function createSearchCompareRoutes(deps: SearchCompareRouteDeps): RouteHandler {
  return async ({ req, res, path, method, auth, json, readBody }) => {
    if (path !== SEARCH_COMPARE_PATH) return PASS;
    if (method !== "POST") return json(res, 405, { error: "method_not_allowed" });
    if (!auth.scopes.includes("admin") || fromLocalTools(auth)) return json(res, 403, { error: "Only the owner can compare searches." });
    if (!deps.available()) return json(res, 404, { error: "This home has no search index." });
    const body = await readBody(req) as { queries?: unknown; sample?: unknown; limits?: unknown } | null;
    const queries = Array.isArray(body?.queries) ? body.queries.filter((query): query is string => typeof query === "string").slice(0, 500) : [];
    const limits = Array.isArray(body?.limits) ? body.limits.filter((value): value is number => Number.isInteger(value) && value > 0 && value <= 1_000).slice(0, 4) : [];
    const sample = Number.isInteger(body?.sample) ? Math.min(Math.max(Number(body!.sample), 0), 500) : 0;
    return json(res, 200, await deps.compare({ queries, sample, limits }));
  };
}
