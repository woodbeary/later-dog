import type { RequestAuth } from "../request-auth.ts";
import type { WarmIntentOutcome } from "../laterdog/warm-on-intent.ts";
import { PASS, type RouteHandler } from "./table.ts";

const WARM_PATH = /^\/api\/bots\/([\w-]+)\/warm$/;
const THREAD = /^[\w-]+$/;

export type WarmTarget = { botId: string; threadId: string; person: string } | { status: number; error: string };

export interface WarmIntentRouteDeps {
  target(auth: RequestAuth, botId: string, threadId: string): WarmTarget;
  intent(person: string, botId: string, threadId: string): Promise<WarmIntentOutcome>;
}

export function createWarmIntentRoutes(deps: WarmIntentRouteDeps): RouteHandler {
  return async ({ req, res, method, path, auth, json, readBody, url }) => {
    const m = WARM_PATH.exec(path);
    if (!m || method !== "POST") return PASS;
    const body = await readBody(req);
    const threadId = typeof body?.threadId === "string" ? body.threadId : "";
    if (!THREAD.test(threadId)) return json(res, 400, { error: "threadId must be a task id" });
    const target = deps.target(auth, m[1]!, threadId);
    if ("error" in target) return json(res, target.status, { error: target.error });
    const pending = deps.intent(target.person, target.botId, target.threadId);
    if (url.searchParams.get("wait") === "1") return json(res, 200, { outcome: await pending });
    void pending.catch(() => {});
    return json(res, 202, { accepted: true });
  };
}
