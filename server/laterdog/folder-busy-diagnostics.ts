import { noteDiagnostic, type DiagnosticFields } from "./diagnostics-journal.ts";
import { BUSY_PREFIX } from "./folder-lock-holder.ts";

export const HELD_LONG_MS = 10 * 60_000;
const HOLDER = /^held by ([A-Za-z0-9._+-]{1,40}) since (\d{1,2}:\d{2} [AP]M UTC) \(pid (\d{1,10}), ([a-z-]{0,24}), (\d{1,9}) min\)/;
const NOTED_HOLDERS_KEPT = 200;
const notedLong = new Set<string>();

export interface FolderBusyIds {
  botId?: string;
  threadId?: string;
}

export function folderBusyFields(message: string, now = Date.now()): DiagnosticFields | null {
  const start = message.indexOf(BUSY_PREFIX);
  if (start < 0) return null;
  const rest = message.slice(start + BUSY_PREFIX.length).split("\n")[0]!;
  const split = rest.indexOf("; ");
  const path = (split < 0 ? rest : rest.slice(0, split)).slice(0, 160);
  const holder = split < 0 ? null : HOLDER.exec(rest.slice(split + 2));
  if (!holder) return { path, holderKnown: false };
  const heldMinutes = Number(holder[5]);
  return {
    path,
    holderKnown: true,
    holderProgram: holder[1]!,
    holderPid: Number(holder[3]),
    holderAction: holder[4]!,
    holderSince: new Date(now - heldMinutes * 60_000).toISOString(),
    heldMinutes,
  };
}

export function noteFolderBusy(failure: unknown, ids: FolderBusyIds = {}, now = Date.now()): boolean {
  const message = failure instanceof Error ? failure.message : typeof failure === "string" ? failure : "";
  const fields = folderBusyFields(message, now);
  if (!fields) return false;
  const who = { ...(ids.botId ? { botId: ids.botId } : {}), ...(ids.threadId ? { threadId: ids.threadId } : {}) };
  noteDiagnostic("folder.busy", { ...who, note: "a waiter gave up on the working folder's checkout lock", fields });
  if (fields.holderKnown && Number(fields.heldMinutes) * 60_000 >= HELD_LONG_MS) {
    const key = `${fields.path}:${fields.holderPid}:${fields.holderAction}`;
    if (!notedLong.has(key)) {
      if (notedLong.size >= NOTED_HOLDERS_KEPT) notedLong.clear();
      notedLong.add(key);
      noteDiagnostic("folder.held-long", { ...who, note: "the checkout lock has been held past ten minutes while others wait", fields });
    }
  }
  return true;
}

export function forgetHeldLongNotes(): void {
  notedLong.clear();
}
