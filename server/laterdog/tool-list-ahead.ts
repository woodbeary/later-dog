import type { IncomingMessage } from "node:http";

import { isProxied } from "../request-auth.ts";

export const TOOL_LIST_AHEAD_PATH = "/api/internal/computer/mcp";
export const TOOL_LIST_AHEAD_BYTES = 4_096;

export interface ToolListAsk {
  method: string;
  path: string;
  req: IncomingMessage;
  readBody(req: IncomingMessage, limit: number): Promise<unknown>;
}

const OWN_ADDRESSES: ReadonlySet<string> = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

export function fromThisMachineItself(req: IncomingMessage): boolean {
  return OWN_ADDRESSES.has(req.socket.remoteAddress ?? "") && !isProxied(req);
}

export async function asksOnlyWhichComputerToolsExist(ask: ToolListAsk): Promise<boolean> {
  if (ask.method !== "POST" || ask.path !== TOOL_LIST_AHEAD_PATH || !fromThisMachineItself(ask.req)) return false;
  const body = await ask.readBody(ask.req, TOOL_LIST_AHEAD_BYTES).catch(() => null);
  return Boolean(body) && typeof body === "object" && (body as { method?: unknown }).method === "tools/list";
}
