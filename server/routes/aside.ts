import { ASIDE_TOLD, ASIDE_WORDS, type AsideAnswer, type AsideAsk, type AsideLine } from "../laterdog/aside.ts";
import type { RequestAuth } from "../request-auth.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface AsideRouteDeps {
  task(botId: string, threadId: unknown): { id: string; threadId: string };
  refusal(auth: RequestAuth, threadId: string): string | null;
  answer(ask: AsideAsk, gone: AbortSignal): Promise<AsideAnswer>;
}

const MAX_BODY = 32 * 1024;

const isLine = (value: unknown): value is AsideLine => {
  const line = value as Partial<AsideLine> | null;
  return typeof line === "object" && line !== null && (line.by === "you" || line.by === "dog") && typeof line.text === "string";
};

export function createAsideRoutes(deps: AsideRouteDeps): RouteHandler {
  return async ({ req, res, path, method, auth, json, readBody }) => {
    const botId = method === "POST" ? path.match(/^\/api\/bots\/([\w-]+)\/aside$/)?.[1] : undefined;
    if (!botId) return PASS;
    const body = await readBody(req, MAX_BODY);
    const text = typeof body?.text === "string" ? body.text.trim() : "";
    if (!text || text.length > ASIDE_WORDS) return json(res, 400, { error: "Send what was said as text." });
    if (typeof body?.threadId !== "string") return json(res, 400, { error: "threadId must be a task id" });
    const told: unknown = body.told ?? [];
    if (!Array.isArray(told) || !told.every(isLine)) return json(res, 400, { error: "told must be a list of lines" });
    const task = deps.task(botId, body.threadId);
    const refusal = deps.refusal(auth, task.threadId);
    if (refusal) return json(res, 403, { error: refusal });
    const gone = new AbortController();
    res.on("close", () => gone.abort());
    res.setHeader("cache-control", "no-store");
    const answer = await deps.answer({ botId: task.id, threadId: task.threadId, text, told: told.slice(-ASIDE_TOLD) }, gone.signal);
    if (!answer.ok) return json(res, answer.status, { error: answer.error });
    return json(res, 200, { say: answer.say, pass: answer.pass });
  };
}
