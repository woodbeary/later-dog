import { realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import type { EngineWorkFolder } from "./engine-folder-sync.ts";
import type { EngineWorkFolders } from "./engine-opener.ts";
import { publishNewTaskFolders } from "./task-machine-folders.ts";

export interface TurnPlacement { mounted: boolean; required: boolean; opener: boolean }

export function opensOnDogComputer(placement: TurnPlacement): boolean {
  return placement.mounted && placement.required && placement.opener;
}

export type TurnFoldersStart = (how: { background: boolean; dogFolderReady: () => void }) => Promise<void>;

const knownDogFolders = new Set<string>();

export async function turnFoldersBeforeEngine(input: {
  botId: string;
  placement: TurnPlacement;
  prepare: TurnFoldersStart;
  failed: (error: unknown) => void;
  known?: Set<string>;
}): Promise<"waited" | "background"> {
  const known = input.known ?? knownDogFolders;
  if (!opensOnDogComputer(input.placement)) {
    await input.prepare({ background: false, dogFolderReady: () => known.add(input.botId) });
    return "waited";
  }
  const dogKnown = known.has(input.botId);
  let dogFolderMade = false;
  let dogFolderReady!: () => void;
  const dogFolder = new Promise<void>((done) => { dogFolderReady = done; });
  const all = input.prepare({ background: true, dogFolderReady: () => { dogFolderMade = true; known.add(input.botId); dogFolderReady(); } });
  void all.then(() => { known.add(input.botId); }, (error: unknown) => { if (dogKnown || dogFolderMade) input.failed(error); });
  if (!dogKnown) await Promise.race([dogFolder, all]);
  return "background";
}

export function newChatFoldersPublished(
  assign: EngineWorkFolders,
  isNewChat: (botId: string, threadId: string) => boolean,
  note: (botId: string, threadId: string) => void,
  publish: typeof publishNewTaskFolders = publishNewTaskFolders,
): EngineWorkFolders {
  return async (input) => {
    const folders = await assign(input);
    if ((await publish(folders, input.threadId, isNewChat(input.botId, input.threadId))).length) note(input.botId, input.threadId);
    return folders;
  };
}

export async function publishNewChatFolder(
  folder: EngineWorkFolder,
  folderId: string,
  isNewChat: (threadId: string) => boolean,
  publish: typeof publishNewTaskFolders = publishNewTaskFolders,
): Promise<void> {
  const threadId = folderId.startsWith("task-") ? folderId.slice("task-".length) : null;
  if (threadId) await publish([folder], threadId, isNewChat(threadId));
}

export function ownChatFolderStandIn(dataDir: string, botId: string | undefined, threadId: string, folder: string, error: unknown): string | undefined {
  if ((error as NodeJS.ErrnoException | null)?.code !== "ENOENT" || !botId) return undefined;
  if (![botId, threadId].every((value) => /^[\w-]{1,128}$/.test(value))) return undefined;
  if (resolve(folder) !== join(resolve(dataDir), "task-workspaces", botId, threadId)) return undefined;
  try { return join(realpathSync(dataDir), "task-workspaces", botId, threadId); } catch { return undefined; }
}
