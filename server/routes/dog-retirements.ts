import type { RequestAuth } from "../request-auth.ts";
import type { DogRetirementService } from "../laterdog/dog-retirement.ts";
import { readRetiredDogs } from "../laterdog/retired-dogs.ts";
import { PASS, type RouteHandler } from "./table.ts";

const ONE = /^\/api\/laterdog\/dog-retirements\/([\w-]{1,128})$/;
const THREAD = /^[A-Za-z0-9_-]{1,123}$/;

export function createDogRetirementRoutes(deps: { file: string; retirement: DogRetirementService; allowed(auth: RequestAuth): boolean }): RouteHandler {
  return async ({ req, res, path, method, auth, json, readBody }) => {
    const one = ONE.exec(path);
    if (path !== "/api/laterdog/dog-retirements" && !one) return PASS;
    if (!deps.allowed(auth)) return json(res, 403, { error: "Only the owner can see or finish deleted dogs' cleanup." });
    res.setHeader("cache-control", "no-store");
    if (!one) return method === "GET" ? json(res, 200, { dogs: readRetiredDogs(deps.file) }) : json(res, 405, { error: "method not allowed" });
    if (method !== "POST") return json(res, 405, { error: "method not allowed" });
    if (!String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) return json(res, 415, { error: "content-type must be application/json" });
    const body = await readBody(req, 64 * 1024).catch(() => null) as { threads?: unknown } | null;
    const threads = Array.isArray(body?.threads) ? body.threads : [];
    if (threads.length > 1000 || !threads.every((thread): thread is string => typeof thread === "string" && THREAD.test(thread))) return json(res, 400, { error: "threads must be chat ids" });
    const botId = one[1]!;
    const claimed = deps.retirement.leftover(botId, threads);
    if (!claimed) return json(res, 409, { error: "That dog still exists; delete it instead." });
    const finished = await deps.retirement.finish(botId);
    return json(res, finished ? 200 : 202, { dog: botId, finished, retirement: readRetiredDogs(deps.file)[botId] });
  };
}
