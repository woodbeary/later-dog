import { join, relative, resolve, sep } from "node:path";

import { DATA_DIR } from "../config.ts";
import { createMountGuard, mountFiles, type ComputerState } from "./mount-guard.ts";
import { watchMountedPaths } from "./sync-tripwire.ts";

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
  const { jobComputer } = await import("../computers.ts");
  const found = await jobComputer(owner);
  return found.state === "unsure" ? "starting" : found.state;
}

export const mountGuard = createMountGuard({ roots: () => [WORKSPACES_DIR], chatRoots: () => [TASK_WORKSPACES_DIR], folders: () => mountedFolders, computerState: ownerComputer });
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
