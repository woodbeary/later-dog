import type { InternalRouteHandler } from "./internal.ts";
import { PASS } from "./table.ts";

export const SEND_MESSAGE_PATH = "/api/internal/send-message";
export const SEND_MESSAGE_MAX = 2000;
export const SEND_MESSAGE_PER_TURN = 4;

export interface SendMessageRouteDeps {
  liveTurn(threadId: string): string | undefined;
  send(botId: string, threadId: string, turnId: string, text: string): void;
  active(capability: unknown): boolean;
}

export function createSendMessageRoute(deps: SendMessageRouteDeps): InternalRouteHandler {
  const sentByTurn = new Map<string, number>();
  return async ({ res, path, method, json, sender, threadId, capability, readBody }) => {
    if (method !== "POST" || path !== SEND_MESSAGE_PATH) return PASS;
    const body = await readBody();
    const text = typeof body.text === "string" ? body.text.trim() : "";
    if (!text) return json(res, 400, { error: "send_message needs text: the message itself." });
    if (text.length > SEND_MESSAGE_MAX) return json(res, 400, { error: `send_message is limited to ${SEND_MESSAGE_MAX} characters; this one is ${text.length}. Split it or shorten it.` });
    if (!deps.active(capability)) throw Object.assign(new Error("the internal turn capability has expired"), { status: 401 });
    const turnId = deps.liveTurn(threadId);
    if (!turnId) return json(res, 409, { error: "This turn has ended. Put the message in your reply instead." });
    const key = `${threadId}:${turnId}`;
    const sent = sentByTurn.get(key) ?? 0;
    if (sent >= SEND_MESSAGE_PER_TURN) return json(res, 429, { error: `Already sent ${SEND_MESSAGE_PER_TURN} messages this turn. Put the rest in your reply.` });
    if (sentByTurn.size > 500) sentByTurn.clear();
    sentByTurn.set(key, sent + 1);
    deps.send(sender.id, threadId, turnId, text);
    return json(res, 200, { text: "Sent. The person sees it now as its own message; keep going." });
  };
}
