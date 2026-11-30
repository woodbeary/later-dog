import { readFileSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { DATA_DIR } from "../config.ts";

export const FOLDER_TOOL_ENV = "LATERDOG_FOLDER_TOOL";
export const PACKAGED_FOLDER_TOOL = "/app/cloud/bin/laterdog-folder";
export const FOLDER_TOOL_SWITCH = "folder-tool";

let loaded: { path: string; version: string; bytes: Buffer } | undefined;

export function folderToolSwitchedOff(dataDir = DATA_DIR): boolean {
  try {
    return readFileSync(join(dataDir, FOLDER_TOOL_SWITCH), "utf8").trim() === "node";
  } catch {
    return false;
  }
}

export function homeFolderTool(env: NodeJS.ProcessEnv = process.env, dataDir = DATA_DIR): Buffer | undefined {
  if (folderToolSwitchedOff(dataDir)) return undefined;
  const path = env[FOLDER_TOOL_ENV] || PACKAGED_FOLDER_TOOL;
  const info = statSync(path, { throwIfNoEntry: false });
  if (!info?.isFile() || info.size === 0) return undefined;
  const version = `${info.mtimeMs}:${info.size}:${info.ino}`;
  if (loaded?.path !== path || loaded.version !== version) loaded = { path, version, bytes: readFileSync(path) };
  return loaded.bytes;
}

export function nativeFolderToolOn(env: NodeJS.ProcessEnv = process.env, dataDir = DATA_DIR): boolean {
  if (folderToolSwitchedOff(dataDir)) return false;
  const info = statSync(env[FOLDER_TOOL_ENV] || PACKAGED_FOLDER_TOOL, { throwIfNoEntry: false });
  return Boolean(info?.isFile() && info.size > 0);
}

export async function readFolderToolAhead(env: NodeJS.ProcessEnv = process.env, dataDir = DATA_DIR): Promise<void> {
  if (folderToolSwitchedOff(dataDir)) return;
  const path = env[FOLDER_TOOL_ENV] || PACKAGED_FOLDER_TOOL;
  const info = statSync(path, { throwIfNoEntry: false });
  if (!info?.isFile() || info.size === 0) return;
  const version = `${info.mtimeMs}:${info.size}:${info.ino}`;
  if (loaded?.path === path && loaded.version === version) return;
  const bytes = await readFile(path);
  loaded = { path, version, bytes };
}
