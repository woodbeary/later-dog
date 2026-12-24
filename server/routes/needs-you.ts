import type { WireMessage } from "../../shared/wire.ts";
import { cardNeed } from "../laterdog/delegated-needs-you.ts";
import { PASS, type RouteHandler } from "./table.ts";

export type NeedKind = "secure-form" | "secret" | "device-approval" | "takeover";

export function needKind(message: WireMessage): NeedKind | undefined {
  if (message.secureForm) return "secure-form";
  if (message.secret) return "secret";
  if (message.card?.deviceApproval) return "device-approval";
  if (message.card?.takeoverRequest) return "takeover";
  return undefined;
}

export interface NeedsYouDismissDeps {
  message(botId: string, threadId: string, messageId: string): WireMessage | undefined;
  dismiss: Record<NeedKind, (botId: string, threadId: string, message: WireMessage) => boolean>;
  dismissed?(botId: string, threadId: string, message: WireMessage): void;
}

export function createNeedsYouDismissRoute(deps: NeedsYouDismissDeps): RouteHandler {
  return async ({ req, res, path, method, json, readBody }) => {
    const m = path.match(/^\/api\/bots\/([\w-]+)\/needs-you\/([\w-]+)\/dismiss$/);
    if (!m || method !== "POST") return PASS;
    const body = await readBody(req, 4_096);
    const threadId = String(body?.threadId ?? "");
    const message = threadId ? deps.message(m[1]!, threadId, m[2]!) : undefined;
    const kind = message ? needKind(message) : undefined;
    if (!message || !kind) return json(res, 404, { error: "Nothing here is waiting on you." });
    if (cardNeed(message)?.status !== "waiting") return json(res, 200, { dismissed: true });
    const asker = message.from?.botId ?? m[1]!;
    if (!deps.dismiss[kind](asker, threadId, message)) return json(res, 409, { error: "This can't be closed right now. Open it to answer it." });
    deps.dismissed?.(asker, threadId, message);
    return json(res, 200, { dismissed: true });
  };
}
