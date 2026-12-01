import { PASS, type RouteHandler } from "./table.ts";

const VAULT_CARD_PATH = /^\/api\/bots\/([\w-]+)\/secret-cards\/([\w-]+)\/vault$/;
export const VAULT_CARD_BODY_BYTES = 16_384;

export interface VaultCardRouteDeps {
  save(botId: string, threadId: string, messageId: string, value: string): { status: number; body: Record<string, unknown> };
}

export function createVaultCardRoute(deps: VaultCardRouteDeps): RouteHandler {
  return async ({ req, res, method, path, json, readBody }) => {
    const match = VAULT_CARD_PATH.exec(path);
    if (!match || method !== "POST") return PASS;
    const body = await readBody(req, VAULT_CARD_BODY_BYTES);
    const value = typeof body.value === "string" ? body.value.trim() : "";
    const saved = deps.save(match[1]!, String(body.threadId ?? ""), match[2]!, value);
    return json(res, saved.status, saved.body);
  };
}
