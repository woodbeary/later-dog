import { findRest, REST_REFUSALS, restRefusal, type DogRest } from "../laterdog/dog-rest.ts";
import type { BotRecord } from "../store.ts";
import type { InternalRouteHandler } from "./internal.ts";
import { PASS } from "./table.ts";

export const DELETE_DOG_PATH = "/api/internal/delete-bot";
export const RESTORE_DOG_PATH = "/api/internal/restore-bot";
export const DELETE_NEEDS_FULL_ACCESS = "deleting a dog needs Full access; the person can turn it on in Settings or delete the dog from the sidebar";

export interface DogRestRouteDeps {
  ownsThread(sender: BotRecord, threadId: string): boolean;
  fullAccess(sender: BotRecord, threadId: string): boolean;
  rests(): DogRest[];
  restore(botId: string): { name: string } | null;
  dog(id: string): BotRecord | null;
  mainBotId(): string | null;
  rest(target: BotRecord, by: string): Promise<void>;
}

export function createDogRestRoute(deps: DogRestRouteDeps): InternalRouteHandler {
  return async ({ res, path, method, json, sender, threadId, readBody }) => {
    if (method !== "POST" || (path !== DELETE_DOG_PATH && path !== RESTORE_DOG_PATH)) return PASS;
    const body = await readBody();
    if (!deps.ownsThread(sender, threadId)) return json(res, 403, { error: "source conversation does not belong to sender" });
    if (path === RESTORE_DOG_PATH) {
      const wanted = String(body.targetId ?? "").trim();
      if (!wanted) return json(res, 200, { deleted: deps.rests().map((rest) => ({ id: rest.botId, name: rest.name, at: rest.at })) });
      const rest = findRest(deps.rests(), wanted);
      if (!rest) return json(res, 404, { error: "no dog by that name or id is in Recently deleted" });
      const restored = deps.restore(rest.botId);
      return restored ? json(res, 200, { ok: true, name: restored.name }) : json(res, 404, { error: "that dog was deleted for good" });
    }
    if (!deps.fullAccess(sender, threadId)) return json(res, 403, { error: DELETE_NEEDS_FULL_ACCESS });
    const target = deps.dog(String(body.targetId ?? ""));
    const refusal = restRefusal({ target, caller: sender.id, main: deps.mainBotId(), resting: Boolean(target && deps.rests().some((rest) => rest.botId === target.id)) });
    if (refusal) return json(res, refusal === "missing" ? 404 : 409, { error: REST_REFUSALS[refusal] });
    await deps.rest(target!, sender.id);
    return json(res, 200, { ok: true, name: target!.name, restorable: true });
  };
}
