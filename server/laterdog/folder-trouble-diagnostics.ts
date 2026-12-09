import { noteDiagnostic } from "./diagnostics-journal.ts";
import type { FolderTroubleChange } from "./mount-guard.ts";

const seconds = (ms: number) => Math.round(ms / 1000);

export function noteFolderTrouble(change: FolderTroubleChange, owner: (folder: string) => string | null): void {
  const botId = owner(change.folder);
  const who = botId ? { botId } : {};
  if (change.change === "trouble") {
    noteDiagnostic("folder.trouble", { ...who, note: "a dog's folder stopped answering", fields: { folder: change.folder, trouble: change.trouble, detail: change.detail } });
  } else if (change.change === "answers") {
    noteDiagnostic("folder.answers", { ...who, note: "a dog's folder answers again", fields: { folder: change.folder, trouble: change.trouble, downSeconds: seconds(change.downMs), tries: change.tries } });
  } else {
    noteDiagnostic("folder.unwatched", { ...who, note: "the folder guard stopped rechecking a folder in trouble", fields: { folder: change.folder, trouble: change.trouble, downSeconds: seconds(change.downMs), computer: change.computer } });
  }
}
