import { clientDiagnostic, diagnosticLine, parseDiagnosticsQuery, readDiagnostics, recordDiagnostic } from "../laterdog/diagnostics-journal.ts";
import { homeLogReader } from "./home-log.ts";
import { PASS, type RouteHandler } from "./table.ts";

export const DIAGNOSTICS_PATH = "/api/diagnostics";
export const CLIENT_DIAGNOSTICS_PATH = "/api/diagnostics/client";
export const CLIENT_DIAGNOSTICS_PER_HOUR = 60;
const HOUR_MS = 60 * 60_000;

export interface DiagnosticsRouteDeps {
  dir(): string | null;
  log(line: string): void;
  now?(): number;
}

export function createDiagnosticsRoutes(deps: DiagnosticsRouteDeps): RouteHandler {
  const posted: number[] = [];
  return async ({ req, res, url, path, method, auth, json, readBody }) => {
    if (path === CLIENT_DIAGNOSTICS_PATH) {
      if (method !== "POST") return json(res, 405, { error: "POST only" });
      const dir = deps.dir();
      if (!dir) return json(res, 404, { error: "This later.dog keeps no diagnostics." });
      const now = deps.now?.() ?? Date.now();
      while (posted.length && now - posted[0]! >= HOUR_MS) posted.shift();
      if (posted.length >= CLIENT_DIAGNOSTICS_PER_HOUR) return json(res, 429, { error: "Enough diagnostics for this hour." });
      const parsed = clientDiagnostic.safeParse(await readBody(req, 64_000));
      if (!parsed.success) return json(res, 400, { error: "not a diagnostics report" });
      posted.push(now);
      await recordDiagnostic(dir, { ...parsed.data, at: new Date(now).toISOString() });
      deps.log(diagnosticLine(parsed.data));
      return json(res, 201, { ok: true });
    }
    if (path !== DIAGNOSTICS_PATH) return PASS;
    if (method !== "GET") return json(res, 405, { error: "GET only" });
    const dir = deps.dir();
    if (!dir) return json(res, 404, { error: "This later.dog keeps no diagnostics." });
    if (!homeLogReader(auth)) return json(res, 403, { error: "Only the owner can read diagnostics." });
    const query = parseDiagnosticsQuery(url.searchParams, deps.now?.() ?? Date.now());
    if (typeof query === "string") return json(res, 400, { error: query });
    const entries = await readDiagnostics(dir, query);
    res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
    res.end(JSON.stringify({ entries }));
  };
}
