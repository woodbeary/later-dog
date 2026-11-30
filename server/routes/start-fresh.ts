import type { RequestAuth } from "../request-auth.ts";
import { checkStartFresh, type FreshRow } from "../laterdog/compaction-continue.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface StartFreshTask {
  id: string;
  threadId: string;
}

export interface StartFreshRouteDeps {
  task(botId: string, threadId: string): StartFreshTask;
  refusal(auth: RequestAuth, threadId: string): string | null;
  busy(botId: string, threadId: string): boolean;
  path(threadId: string): readonly FreshRow[];
  startFresh(task: StartFreshTask, rowId: string, requestMessageId: string | undefined): Promise<void>;
}

export function createStartFreshRoutes(deps: StartFreshRouteDeps): RouteHandler {
  return async ({ req, res, path, method, auth, json, readBody }) => {
    const m = path.match(/^\/api\/bots\/([\w-]+)\/start-fresh$/);
    if (!m || method !== "POST") return PASS;
    const body = await readBody(req);
    if (typeof body?.threadId !== "string") return json(res, 400, { error: "threadId must be a task id" });
    if (typeof body?.messageId !== "string") return json(res, 400, { error: "messageId must name the row to start fresh from" });
    const task = deps.task(m[1]!, body.threadId);
    const refusal = deps.refusal(auth, task.threadId);
    if (refusal) return json(res, 403, { error: refusal });
    const check = checkStartFresh(deps.path(task.threadId), body.messageId, deps.busy(task.id, task.threadId));
    if (!check.ok) return json(res, check.status, { error: check.error });
    await deps.startFresh(task, body.messageId, check.requestMessageId);
    return json(res, 202, { ok: true, threadId: task.threadId });
  };
}
