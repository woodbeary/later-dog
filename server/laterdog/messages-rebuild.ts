import { existsSync, renameSync, rmSync } from "node:fs";
import { Worker } from "node:worker_threads";
import type { DatabaseSync } from "node:sqlite";

export const MESSAGES_REBUILD_ENV = "LATERDOG_MESSAGES_REBUILD";
const PARALLEL = 6;
const PAGE = 500;

export interface ObjectPage {
  rows: Array<{ id: string; at: number; json: string; ord: number }>;
  more: boolean;
  leaf: string | null;
}

export interface RebuiltMemoryFile {
  dog: string;
  path: string;
  text: string;
  mtimeMs: number;
  bytes: number;
}

export interface MessagesRebuildDeps {
  file: string;
  open(file: string): DatabaseSync;
  chats(): string[];
  page(threadId: string, after: number, limit: number): Promise<ObjectPage>;
  memory?(): Promise<RebuiltMemoryFile[]>;
  parallel?: number;
  stopped?(): boolean;
  log?(line: string): void;
  now?(): number;
}

export interface MessagesRebuildResult {
  chats: number;
  messages: number;
  memoryFiles: number;
  ms: number;
  placed: boolean;
}

export class MessagesRebuildStopped extends Error {}

const yieldNow = () => new Promise<void>((resolve) => setImmediate(resolve));

export function rebuildingFile(file: string): string {
  return `${file}.rebuild`;
}

function within(database: DatabaseSync, work: () => void): void {
  database.exec("BEGIN IMMEDIATE");
  try {
    work();
    database.exec("COMMIT");
  } catch (error) {
    try { database.exec("ROLLBACK"); } catch {}
    throw error;
  }
}

export async function rebuildMessages(deps: MessagesRebuildDeps): Promise<MessagesRebuildResult> {
  const now = deps.now ?? Date.now;
  const started = now();
  const target = rebuildingFile(deps.file);
  for (const suffix of ["", "-wal", "-shm"]) rmSync(`${target}${suffix}`, { force: true });
  const database = deps.open(target);
  const insert = database.prepare("INSERT INTO mirror.messages (thread_id, id, at, role, kind, text, json) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(thread_id, id) DO NOTHING");
  const leaf = database.prepare("INSERT INTO mirror.thread_state (thread_id, active_leaf_id) VALUES (?, ?) ON CONFLICT(thread_id) DO UPDATE SET active_leaf_id = excluded.active_leaf_id");
  const memory = database.prepare("INSERT INTO mirror.memory_files (bot_id, path, text, mtime_ms, bytes) VALUES (?, ?, ?, ?, ?) ON CONFLICT(bot_id, path) DO NOTHING");
  const chats = [...new Set(deps.chats())];
  let messages = 0;
  let memoryFiles = 0;
  let next = 0;
  const stop = () => {
    if (deps.stopped?.() || existsSync(deps.file)) throw new MessagesRebuildStopped("messages.db came back another way");
  };
  const worker = async () => {
    while (next < chats.length) {
      const threadId = chats[next++]!;
      let after = 0;
      let last: string | null = null;
      let rows = 0;
      for (;;) {
        stop();
        const page = await deps.page(threadId, after, PAGE);
        stop();
        within(database, () => {
          for (const row of page.rows) {
            const message = JSON.parse(row.json) as { role?: unknown; kind?: unknown; text?: unknown };
            insert.run(threadId, row.id, row.at, String(message.role ?? ""), String(message.kind ?? ""), typeof message.text === "string" ? message.text : null, row.json);
          }
        });
        messages += page.rows.length;
        rows += page.rows.length;
        last = page.leaf;
        if (!page.more || !page.rows.length) break;
        after = page.rows.at(-1)!.ord;
        await yieldNow();
      }
      if (rows || last !== null) within(database, () => void leaf.run(threadId, last));
      await yieldNow();
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(deps.parallel ?? PARALLEL, Math.max(1, chats.length)) }, worker));
    const files = deps.memory ? await deps.memory().catch((error: unknown) => {
      deps.log?.(`[messages-rebuild] memory files come back as each dog's memory is next read: ${(error as Error).message}`);
      return [];
    }) : [];
    within(database, () => {
      for (const file of files) memoryFiles += Number(memory.run(file.dog, file.path, file.text, Math.trunc(file.mtimeMs), file.bytes).changes);
    });
    stop();
    database.exec("PRAGMA mirror.wal_checkpoint(TRUNCATE)");
  } catch (error) {
    database.close();
    for (const suffix of ["", "-wal", "-shm"]) rmSync(`${target}${suffix}`, { force: true });
    throw error;
  }
  database.close();
  for (const suffix of ["-wal", "-shm"]) rmSync(`${target}${suffix}`, { force: true });
  let placed = false;
  if (!existsSync(deps.file)) {
    renameSync(target, deps.file);
    placed = true;
  } else rmSync(target, { force: true });
  const result = { chats: chats.length, messages, memoryFiles, ms: now() - started, placed };
  deps.log?.(`[messages-rebuild] ${placed ? "brought back" : "built but did not need"} messages.db from ${result.chats} chat object(s): ${messages} message(s), ${memoryFiles} memory file(s) in ${Math.round(result.ms / 100) / 10} s`);
  return result;
}

const RETRY_MS = [5_000, 15_000, 30_000, 60_000] as const;

export async function rebuildUntilDone(deps: MessagesRebuildDeps, wait: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms))): Promise<MessagesRebuildResult | null> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await rebuildMessages(deps);
    } catch (error) {
      if (error instanceof MessagesRebuildStopped) {
        deps.log?.(`[messages-rebuild] stopped: ${error.message}`);
        return null;
      }
      const delay = RETRY_MS[Math.min(attempt, RETRY_MS.length - 1)]!;
      deps.log?.(`[messages-rebuild] could not bring back messages.db from the chat objects (${(error as Error).message}); trying again in ${delay / 1000} s while the home serves from its index and the objects`);
      await wait(delay);
    }
  }
}

export async function rebuiltMemoryFiles(
  dogs: readonly string[],
  indexed: (dog: string) => Promise<ReadonlyArray<{ path: string; text: string; mtime: number }> | null>,
  stat: (dog: string, path: string) => Promise<{ mtimeMs: number; size: number } | null>,
): Promise<RebuiltMemoryFile[]> {
  const out: RebuiltMemoryFile[] = [];
  for (const dog of dogs) {
    for (const file of (await indexed(dog)) ?? []) {
      const found = await stat(dog, file.path);
      if (found && Math.trunc(found.mtimeMs) === Math.trunc(file.mtime)) out.push({ dog, path: file.path, text: file.text, mtimeMs: file.mtime, bytes: found.size });
    }
  }
  return out;
}

export interface RebuildJobOptions {
  file: string;
  origin: string;
  home: string;
  bootstrapSecret: string;
  chats(): Array<{ chat: string; dog: string }>;
  memory(): Promise<RebuiltMemoryFile[]>;
}

export function rebuildOffThread(options: RebuildJobOptions): () => Promise<MessagesRebuildResult> {
  return async (): Promise<MessagesRebuildResult> => {
    const memory = await options.memory().catch(() => []);
    const source = new URL("./messages-rebuild.worker.ts", import.meta.url);
    const worker = new Worker(existsSync(source) ? source : new URL("./laterdog/messages-rebuild.worker.js", import.meta.url), {
      workerData: { file: options.file, origin: options.origin, home: options.home, bootstrapSecret: options.bootstrapSecret, chats: options.chats(), memory },
      execArgv: [],
    });
    try {
      return await new Promise<MessagesRebuildResult>((resolve, reject) => {
        worker.once("message", (reply: { result?: MessagesRebuildResult; error?: string; stopped?: boolean }) => {
          if (reply.result) resolve(reply.result);
          else reject(reply.stopped ? new MessagesRebuildStopped(reply.error ?? "stopped") : new Error(reply.error ?? "the rebuild stopped"));
        });
        worker.once("error", reject);
        worker.once("exit", (code) => reject(new Error(`the rebuild worker exited with code ${code}`)));
      });
    } finally {
      void worker.terminate();
    }
  };
}

export async function rebuildOffThreadUntilDone(options: RebuildJobOptions, log: (line: string) => void, wait: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms))): Promise<MessagesRebuildResult | null> {
  const run = rebuildOffThread(options);
  for (let attempt = 0; ; attempt += 1) {
    try {
      const result = await run();
      log(`[messages-rebuild] ${result.placed ? "brought back" : "built but did not need"} messages.db from ${result.chats} chat object(s) off the main thread: ${result.messages} message(s), ${result.memoryFiles} memory file(s) in ${Math.round(result.ms / 100) / 10} s`);
      return result;
    } catch (error) {
      if (error instanceof MessagesRebuildStopped || existsSync(options.file)) {
        log(`[messages-rebuild] stopped: ${(error as Error).message}`);
        return null;
      }
      const delay = RETRY_MS[Math.min(attempt, RETRY_MS.length - 1)]!;
      log(`[messages-rebuild] could not bring back messages.db from the chat objects (${(error as Error).message}); trying again in ${delay / 1000} s while the home serves from its index and the objects`);
      await wait(delay);
    }
  }
}
