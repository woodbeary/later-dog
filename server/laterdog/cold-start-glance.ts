import { dogFiles } from "./dog-mounts.ts";
import { keptAnswers } from "./kept-answers.ts";
import { MOUNTED_FOLDER_GLANCE_MS } from "./mounted-folder-gate.ts";

export const COLD_START_GLANCE_MS = MOUNTED_FOLDER_GLANCE_MS;

export interface ColdStartFiles {
  readText(path: string): Promise<string | null>;
  isFolder(path: string): Promise<boolean>;
}

export function coldStartGlances(files: ColdStartFiles, waitMs = COLD_START_GLANCE_MS) {
  const texts = keptAnswers<string | null>({ waitMs });
  const folders = keptAnswers<boolean>({ waitMs });
  return {
    text: (path: string) => texts(path, () => files.readText(path), null),
    folder: (path: string) => folders(path, () => files.isFolder(path), false),
  };
}

export const coldStart = coldStartGlances({
  readText: (path) => dogFiles.readText(path),
  isFolder: async (path) => (await dogFiles.lstat(path))?.isDirectory() === true,
});
