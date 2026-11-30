import type { HistoryPage } from "../../shared/history-object.ts";
import { requestedPageSize } from "../laterdog/snapshot-page.ts";
import { PASS, type RouteHandler } from "./table.ts";

const HISTORY = /^\/api\/threads\/([\w-]+)\/history$/;

export interface ThreadHistoryRouteDeps {
  known(threadId: string): boolean;
  kept(): boolean;
  pageBefore(threadId: string, before: number | null, limit: number): Promise<HistoryPage>;
  message(json: string): unknown;
  defaultPage: number;
}

export function createThreadHistoryRoutes(deps: ThreadHistoryRouteDeps): RouteHandler {
  return async ({ res, url, path, method, json }) => {
    const match = method === "GET" ? HISTORY.exec(path) : null;
    if (!match) return PASS;
    const threadId = match[1]!;
    if (!deps.known(threadId)) return json(res, 404, { error: "no such conversation" });
    if (!deps.kept()) return json(res, 409, { error: "chat history is not kept in the chat object on this home" });
    const before = url.searchParams.get("before");
    const cursor = before === null ? null : Number(before);
    if (cursor !== null && !Number.isSafeInteger(cursor)) return json(res, 400, { error: "before must be a whole number" });
    const limit = requestedPageSize(url.searchParams.get("limit")) ?? deps.defaultPage;
    try {
      const page = await deps.pageBefore(threadId, cursor, limit);
      return json(res, 200, { source: "chat-object", more: page.more, activeLeafId: page.leaf,
        messages: page.rows.map((row) => ({ ...(deps.message(row.json) as object), ord: row.ord })) });
    } catch (error) {
      return json(res, 503, { error: `chat history is unavailable right now: ${(error as Error).message}` });
    }
  };
}
