import { join, relative, resolve, sep } from "node:path";

import { DATA_DIR } from "../config.ts";
import { createMountGuard, mountFiles, type ComputerState } from "./mount-guard.ts";
import { watchMountedPaths } from "./sync-tripwire.ts";
import { noteFolderTrouble } from "./folder-trouble-diagnostics.ts";

export const WORKSPACES_DIR = join(DATA_DIR, "workspaces");
export const TASK_WORKSPACES_DIR = join(DATA_DIR, "task-workspaces");

let mountedFolders: readonly string[] = [];

export function guardMountedFolders(paths: readonly string[]): void {
  const roots = [WORKSPACES_DIR, TASK_WORKSPACES_DIR].map((path) => resolve(path));
  mountedFolders = paths.map((path) => resolve(path)).filter((path) => !roots.some((root) => path === root || path.startsWith(`${root}/`)));
}

export function folderOwner(folder: string): string | null {
  for (const root of [WORKSPACES_DIR, TASK_WORKSPACES_DIR]) {
    const rel = relative(resolve(root), resolve(folder));
    if (!rel || rel.startsWith("..") || rel.startsWith(sep)) continue;
    const owner = rel.split(sep)[0]!;
    return /^[A-Za-z0-9_-]{1,128}$/.test(owner) ? owner : null;
  }
  return null;
}

async function ownerComputer(folder: string): Promise<ComputerState> {
  const owner = folderOwner(folder);
  if (!owner) return "unknown";
  const [{ computersSelected }, { jobComputer }] = await Promise.all([import("./cloud-computers.ts"), import("../computers.ts")]);
  if (!computersSelected()) return "unknown";
  const found = await jobComputer(owner);
  return found.state === "unsure" ? "starting" : found.state;
}

async function wakeOwnerComputer(folder: string, budgetMs: number): Promise<void> {
  const owner = folderOwner(folder);
  if (!owner) return;
  const { engineComputer } = await import("../computers.ts");
  await engineComputer(owner, AbortSignal.timeout(budgetMs));
}

export const mountGuard = createMountGuard({
  roots: () => [WORKSPACES_DIR], chatRoots: () => [TASK_WORKSPACES_DIR], folders: () => mountedFolders,
  computerState: (folder) => dogFoldersMounted() ? ownerComputer(folder) : Promise.resolve("unknown"),
  wakeComputer: wakeOwnerComputer,
  onChange: (change) => noteFolderTrouble(change, folderOwner),
});
export const dogFiles = mountFiles(mountGuard);

export function dogFoldersMounted(): boolean {
  return process.env.LATERDOG_CLOUD_ROLE === "home" && Boolean(process.env.LATERDOG_WORK_FOLDER_LAYOUT);
}

export function onMountedFolder(path: string): boolean {
  return dogFoldersMounted() && mountGuard.folderOf(resolve(path)) !== null;
}

watchMountedPaths(onMountedFolder);

export async function realFolderPath(path: string): Promise<string | undefined> {
  try { return await dogFiles.realpath(path); } catch { return undefined; }
}
