import { PREVIEW_LINK_PATH, handlePreviewLink, type PreviewLinkDeps } from "../laterdog/preview-links.ts";
import type { InternalRouteHandler } from "./internal.ts";
import { PASS } from "./table.ts";

export interface PreviewLinkRouteDeps extends PreviewLinkDeps {
  owns(botId: string, threadId: string): boolean;
  folders(botId: string, threadId: string): string[];
  active?(capability: unknown): boolean;
}

export function createPreviewLinkRoute(deps: PreviewLinkRouteDeps): InternalRouteHandler {
  return async ({ res, path, method, json, sender, threadId, capability, readBody }) => {
    if (method !== "POST" || path !== PREVIEW_LINK_PATH) return PASS;
    if (!deps.owns(sender.id, threadId)) return json(res, 403, { error: "source conversation does not belong to sender" });
    const body = await readBody();
    let callerGone = false;
    res.once("close", () => { if (!res.writableEnded) callerGone = true; });
    const active = () => !callerGone && (!deps.active || deps.active(capability));
    const answer = await handlePreviewLink({ botId: sender.id, body: body && typeof body === "object" ? body as Record<string, unknown> : {}, workingFolder: deps.folders(sender.id, threadId)[0] ?? null, active }, deps);
    if (callerGone) return;
    return json(res, answer.status, answer.error ? { error: answer.error } : { text: answer.text, failed: answer.failed === true });
  };
}
