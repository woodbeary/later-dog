import { dogFiles } from "./dog-mounts.ts";
import { keptAnswers, TURN_FILE_ANSWER_MS } from "./kept-answers.ts";
import { MOUNTED_FOLDER_ANSWER_MS, MOUNTED_FOLDER_GLANCE_MS } from "./mounted-folder-gate.ts";

export const COLD_START_GLANCE_MS = MOUNTED_FOLDER_GLANCE_MS;

export interface ColdStartFiles {
  readText(path: string): Promise<string | null>;
  isFolder(path: string): Promise<boolean>;
}

export interface ColdStartWaits {
  glanceMs: number;
  textMs: number;
  folderMs: number;
}

export interface ColdStartReads {
  text(path: string): Promise<string | null>;
  folder(path: string): Promise<boolean>;
}

const STANDARD_WAITS: ColdStartWaits = { glanceMs: COLD_START_GLANCE_MS, textMs: TURN_FILE_ANSWER_MS, folderMs: MOUNTED_FOLDER_ANSWER_MS };

export function coldStartReads(files: ColdStartFiles, waits: ColdStartWaits = STANDARD_WAITS) {
  const reads = (textMs: number, folderMs: number): ColdStartReads => {
    const texts = keptAnswers<string | null>({ waitMs: textMs });
    const folders = keptAnswers<boolean>({ waitMs: folderMs });
    return {
      text: (path) => texts(path, () => files.readText(path), null),
      folder: (path) => folders(path, () => files.isFolder(path), false),
    };
  };
  const full = reads(waits.textMs, waits.folderMs);
  const glance = reads(waits.glanceMs, waits.glanceMs);
  const newDogs = new Map<string, string>();
  return {
    full,
    newDogCreated(botId: string, threadId: string): void { newDogs.set(botId, threadId); },
    forStart(botId: string | undefined, threadId: string): ColdStartReads {
      return botId !== undefined && newDogs.get(botId) === threadId ? glance : full;
    },
    started(botId: string | undefined): void { if (botId !== undefined) newDogs.delete(botId); },
  };
}

export const coldStart = coldStartReads({
  readText: (path) => dogFiles.readText(path),
  isFolder: async (path) => (await dogFiles.lstat(path))?.isDirectory() === true,
});
