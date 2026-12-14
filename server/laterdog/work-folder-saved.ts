import type { WorkFolderHead } from "../../shared/work-folder-store.ts";
import { folderError } from "./work-folder-namespace.ts";

export async function folderSavedInStorage(call: (path: string) => Promise<Response>): Promise<boolean> {
  const reply = await call("/head");
  if (reply.status === 404) {
    const problem = await reply.json().catch(() => null) as { error?: string } | null;
    if (problem?.error === "never_published") return false;
    throw folderError("EIO");
  }
  if (!reply.ok) throw folderError("EIO");
  const head = await reply.json() as WorkFolderHead;
  if (head.state === "tombstone") return false;
  if (head.state !== "live" || !head.manifest) throw folderError("EIO");
  return true;
}
