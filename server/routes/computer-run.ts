import { handleComputerRun, type ComputerRunDeps } from "../laterdog/computer-run-route.ts";
import type { VaultItems } from "../laterdog/vault-commands.ts";
import type { InternalRouteHandler } from "./internal.ts";
import { PASS } from "./table.ts";

export const COMPUTER_RUN_PATH = "/api/internal/computer-run";

export interface ComputerRunRouteDeps extends ComputerRunDeps {
  owns(botId: string, threadId: string): boolean;
  folders(botId: string, threadId: string): string[];
  active?(capability: unknown): boolean;
  maxWaitMs?(threadId: string): number;
  personWrote?(botId: string, threadId: string, since: number): boolean;
  vaultItems?(capability: unknown): VaultItems;
  errand?(threadId: string, capability: unknown): string | undefined;
}

export function createComputerRunRoute(deps: ComputerRunRouteDeps): InternalRouteHandler {
  return async ({ res, path, method, json, sender, threadId, capability, readBody }) => {
    if (method !== "POST" || path !== COMPUTER_RUN_PATH) return PASS;
    if (!deps.owns(sender.id, threadId)) return json(res, 403, { error: "source conversation does not belong to sender" });
    const body = await readBody();
    const roots = deps.folders(sender.id, threadId);
    let callerGone = false;
    res.once("close", () => { if (!res.writableEnded) callerGone = true; });
    const since = Date.now();
    const active = () => !callerGone && (!deps.active || deps.active(capability));
    const interrupted = deps.personWrote ? () => deps.personWrote!(sender.id, threadId, since) : undefined;
    const answer = await handleComputerRun({ botId: sender.id, body: body && typeof body === "object" ? body : {}, workingFolder: roots[0] ?? null, allowedRoots: roots, threadId, ...(deps.maxWaitMs ? { maxWaitMs: deps.maxWaitMs(threadId) } : {}), active, ...(interrupted ? { interrupted } : {}), ...(deps.vaultItems ? { vault: deps.vaultItems(capability) } : {}), ...(deps.errand ? { errand: () => deps.errand!(threadId, capability) } : {}) }, deps);
    if (callerGone) return;
    return json(res, answer.status, answer.error ? { error: answer.error } : { text: answer.text, failed: answer.failed });
  };
}
