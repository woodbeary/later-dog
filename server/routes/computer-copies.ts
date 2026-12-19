import { PASS, type RouteHandler } from "./table.ts";

export interface CopiesAnswer { status: number; body: unknown }

export interface ComputerCopiesRouteDeps {
  bot(id: string): { id: string } | undefined;
  list(botId: string): Promise<CopiesAnswer>;
  goBack(botId: string, body: unknown): CopiesAnswer;
}

const PATH = /^\/api\/bots\/([\w-]+)\/computer\/(copies|go-back)$/;

export function createComputerCopiesRoutes(deps: ComputerCopiesRouteDeps): RouteHandler {
  return async ({ req, res, path, method, json, readBody }) => {
    const match = PATH.exec(path);
    if (!match) return PASS;
    const listing = match[2] === "copies";
    if (method !== (listing ? "GET" : "POST")) return PASS;
    if (!listing && !String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) {
      return json(res, 415, { error: "content-type must be application/json" });
    }
    const bot = deps.bot(match[1]!);
    if (!bot) return json(res, 404, { error: "no such bot" });
    const answered = listing ? await deps.list(bot.id) : deps.goBack(bot.id, await readBody(req));
    return json(res, answered.status, answered.body);
  };
}
