import { dogFoldersMounted, mountGuard } from "./dog-mounts.ts";
import { memoryFilesReady, workspaceDir } from "../workspace.ts";

export function wakeDogFolderAhead(botId: string, ready: (botId: string) => Promise<unknown> = memoryFilesReady, mounted: () => boolean = dogFoldersMounted): Promise<boolean> {
  if (!mounted() || !/^[A-Za-z0-9_-]{1,128}$/.test(botId)) return Promise.resolve(true);
  return mountGuard.wake(workspaceDir(botId), () => ready(botId));
}
