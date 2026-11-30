import { dirname } from "node:path";
import { taskWorkspacePath, workspaceDir } from "../workspace.ts";
import type { RunBox } from "./computer-runs.ts";
import { guestFolderDir } from "./engine-folder-sync.ts";

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

export function folderPath(botId: string, folderId: string): string | null {
  if (folderId === "dog") return workspaceDir(botId);
  const thread = /^task-([A-Za-z0-9_-]{1,123})$/.exec(folderId)?.[1];
  return thread ? taskWorkspacePath(botId, thread) : null;
}

export function boxLeftovers(botId: string, folders: readonly string[]): string[] {
  const paths = new Set<string>([workspaceDir(botId), dirname(taskWorkspacePath(botId, "x"))]);
  for (const folderId of folders) {
    const path = folderPath(botId, folderId);
    if (!path) continue;
    paths.add(path);
    paths.add(guestFolderDir(path));
  }
  return [...paths];
}

export function boxLeftoverCommand(botId: string, folders: readonly string[]): string {
  return [`rm -rf -- ${boxLeftovers(botId, folders).map(quote).join(" ")}`, "echo laterdog-box-clear"].join(" && ");
}

export async function clearDogOnBox(box: Pick<RunBox, "exec">, botId: string, folders: readonly string[]): Promise<void> {
  const result = await box.exec(boxLeftoverCommand(botId, folders), 120_000);
  if (result.exitCode !== 0 || !result.stdout.includes("laterdog-box-clear")) {
    throw new Error(`the box did not clear the deleted dog's folders (${result.exitCode ?? "no answer"}: ${result.stderr.trim().slice(0, 200)})`);
  }
}
