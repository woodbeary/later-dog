import { dirname } from "node:path";
import { FOLDER_NOT_SAVED, folderAction, type FolderRun } from "../laterdog/dog-folder.ts";
import type { InternalRouteHandler } from "./internal.ts";
import { PASS } from "./table.ts";

export const DOG_FOLDER_PATH = "/api/internal/dog-folder";

export interface DogFolderRouteDeps {
  owns(botId: string, threadId: string): boolean;
  folders(botId: string, threadId: string): string[];
  run: FolderRun;
  ready?(botId: string, threadId: string): Promise<void>;
  attachment?(botId: string, threadId: string, path: unknown): string | null;
}

const ATTACHMENT_READS = new Set(["read", "search"]);
const local: FolderRun = (_path, op) => op();

const CHANGES = new Set(["write", "edit", "delete"]);

export function createDogFolderRoute(deps: DogFolderRouteDeps): InternalRouteHandler {
  return async ({ res, path, method, json, sender, threadId, readBody }) => {
    if (method !== "POST" || path !== DOG_FOLDER_PATH) return PASS;
    if (!deps.owns(sender.id, threadId)) return json(res, 403, { error: "source conversation does not belong to sender" });
    const body = await readBody();
    if (deps.ready && CHANGES.has(String(body?.action))) {
      try { await deps.ready(sender.id, threadId); }
      catch { return json(res, 503, { error: FOLDER_NOT_SAVED }); }
    }
    const attachment = ATTACHMENT_READS.has(String(body?.action)) ? deps.attachment?.(sender.id, threadId, body?.path) : null;
    if (attachment) {
      const answer = await folderAction({ ...body, path: attachment }, [dirname(attachment)], local);
      return json(res, answer.status, answer.error ? { error: answer.error } : { text: answer.text });
    }
    const answer = await folderAction(body && typeof body === "object" ? body : {}, deps.folders(sender.id, threadId), deps.run);
    return json(res, answer.status, answer.error ? { error: answer.error } : { text: answer.text });
  };
}
