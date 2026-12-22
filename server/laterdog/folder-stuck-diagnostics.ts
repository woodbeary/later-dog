import { noteDiagnostic } from "./diagnostics-journal.ts";

export const STUCK_NOTED_AGAIN_MS = 60 * 60_000;
const NOTED_KEPT = 200;
const REFUSALS: ReadonlyArray<readonly [RegExp, string]> = [
  [/Working folder changed on both the computer and durable storage: ([^\n]*)/, "changed on both sides"],
  [/Working folder has conflicting changes under ([^\n]*)/, "conflicting changes under a folder"],
  [/Working folder permissions changed on both sides/, "permissions changed on both sides"],
];
const noted = new Map<string, number>();

export interface FolderStuckIds {
  botId?: string;
  folder?: string;
}

export function folderStuckFields(message: string): { reason: string; at: string } | null {
  for (const [pattern, reason] of REFUSALS) {
    const found = pattern.exec(message);
    if (found) return { reason, at: (found[1] ?? "").trim().slice(0, 160) };
  }
  return null;
}

export function noteFolderStuck(failure: unknown, ids: FolderStuckIds = {}, now = Date.now()): boolean {
  const message = failure instanceof Error ? failure.message : typeof failure === "string" ? failure : "";
  const fields = folderStuckFields(message);
  if (!fields) return false;
  const seen = [ids.botId, ids.folder, fields.reason, fields.at].join("\n");
  if (now - (noted.get(seen) ?? -Infinity) < STUCK_NOTED_AGAIN_MS) return true;
  if (noted.size >= NOTED_KEPT) noted.clear();
  noted.set(seen, now);
  noteDiagnostic("folder.stuck", {
    ...(ids.botId ? { botId: ids.botId } : {}),
    note: "a working folder is not being saved and will not be until one side changes",
    fields: { ...fields, ...(ids.folder ? { folder: ids.folder } : {}) },
  });
  return true;
}

export function forgetFolderStuckNotes(): void {
  noted.clear();
}
