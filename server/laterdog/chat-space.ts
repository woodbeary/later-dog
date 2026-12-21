import { readdirSync, statSync } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { chatTempDir } from "./chat-temp.ts";
import type { HomeSpace } from "./disk-budget.ts";

export const CHAT_SPACE_FRESH_MS = 2 * 60_000;
export const CHAT_WALK_LIMIT_MS = 60_000;
const ENTRIES_PER_CHECK = 512;

export interface FolderBytesOptions {
  dev?: number;
  limitMs?: number;
  now?: () => number;
}

export async function folderBytes(paths: readonly string[], options: FolderBytesOptions = {}): Promise<number> {
  const now = options.now ?? Date.now;
  const until = now() + (options.limitMs ?? CHAT_WALK_LIMIT_MS);
  const pending = [...paths];
  let total = 0;
  let seen = 0;
  while (pending.length) {
    const path = pending.pop()!;
    seen += 1;
    if (seen % ENTRIES_PER_CHECK === 0 && now() > until) break;
    const info = await lstat(path).catch(() => null);
    if (!info || (options.dev !== undefined && info.dev !== options.dev)) continue;
    if (info.isDirectory()) {
      const names = await readdir(path).catch(() => [] as string[]);
      for (const name of names) pending.push(join(path, name));
    } else if (info.isFile() && info.nlink === 1) total += info.blocks * 512;
  }
  return total;
}

export interface ChatSpaceDeps {
  workspacesDir: string;
  tempRoot: string;
  dataDir?: string;
  mounted?: (path: string) => boolean;
  folders?: (threadId: string) => string[];
  walk?: (paths: readonly string[]) => Promise<number>;
  now?: () => number;
  freshMs?: number;
}

export interface ChatSize {
  threadId: string;
  bytes: number;
  measuredAt: number;
}

export interface ChatSpace {
  bytes(threadId: string): number | null;
  folderBytes(folder: string): number | null;
  grew(threadId: string, bytes: number): void;
  refresh(threadId: string): Promise<number>;
  recount(threadId: string): Promise<number>;
  forget(threadId: string): void;
  sizes(): ChatSize[];
}

function entries(dir: string): string[] {
  try { return readdirSync(dir); } catch { return []; }
}

export function chatOfFolder(workspacesDir: string, folder: string): string | null {
  const inside = relative(workspacesDir, folder);
  if (!inside || inside.startsWith("..") || inside.startsWith(sep)) return null;
  const [, threadId] = inside.split(sep);
  return threadId || null;
}

export function chatFolders(workspacesDir: string, tempRoot: string, threadId: string, mounted: (path: string) => boolean = () => false): string[] {
  const listed = mounted(workspacesDir) ? [] : entries(workspacesDir).map((botId) => join(workspacesDir, botId, threadId));
  const owned = listed.filter((dir) => {
    try { return statSync(dir).isDirectory(); } catch { return false; }
  });
  return [...owned, chatTempDir(tempRoot, threadId)];
}

function deviceOf(path: string | undefined): number | undefined {
  if (!path) return undefined;
  try { return statSync(path).dev; } catch { return undefined; }
}

export function createChatSpace(deps: ChatSpaceDeps): ChatSpace {
  const now = deps.now ?? Date.now;
  const freshMs = deps.freshMs ?? CHAT_SPACE_FRESH_MS;
  const folders = deps.folders ?? ((threadId: string) => chatFolders(deps.workspacesDir, deps.tempRoot, threadId, deps.mounted));
  const dev = deviceOf(deps.dataDir);
  const walk = deps.walk ?? ((paths: readonly string[]) => folderBytes(paths, dev === undefined ? {} : { dev }));
  const known = new Map<string, { measured: number; at: number; growth: number }>();
  const running = new Map<string, Promise<number>>();
  let queue: Promise<unknown> = Promise.resolve();

  const refresh = (threadId: string): Promise<number> => {
    const already = running.get(threadId);
    if (already) return already;
    const measuring = queue.then(async () => {
      const measured = await walk(folders(threadId));
      known.set(threadId, { measured, at: now(), growth: 0 });
      return measured;
    }).finally(() => running.delete(threadId));
    queue = measuring.catch(() => undefined);
    running.set(threadId, measuring);
    return measuring;
  };

  const bytes = (threadId: string): number | null => {
    const entry = known.get(threadId);
    if (!entry || now() - entry.at >= freshMs) void refresh(threadId).catch(() => undefined);
    return entry ? entry.measured + entry.growth : null;
  };

  return {
    bytes,
    folderBytes(folder) {
      const threadId = chatOfFolder(deps.workspacesDir, folder);
      return threadId ? bytes(threadId) : null;
    },
    grew(threadId, bytes) {
      const entry = known.get(threadId);
      if (entry && Number.isFinite(bytes)) entry.growth = Math.max(-entry.measured, entry.growth + bytes);
    },
    refresh,
    recount(threadId) {
      const already = running.get(threadId);
      return already ? already.catch(() => 0).then(() => refresh(threadId)) : refresh(threadId);
    },
    forget(threadId) {
      known.delete(threadId);
    },
    sizes: () => [...known].map(([threadId, entry]) => ({ threadId, bytes: entry.measured + entry.growth, measuredAt: entry.at })),
  };
}

export function recountAfterCommand(chats: Pick<ChatSpace, "bytes" | "recount">, threadId: string, space: Pick<HomeSpace, "level" | "quotaBytes"> | null): Promise<number> | null {
  if (!space) return null;
  const bytes = chats.bytes(threadId);
  if (bytes === null || (space.level !== "full" && bytes < space.quotaBytes)) return null;
  return chats.recount(threadId);
}
