import { spawnSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { basename, dirname } from "node:path";
import { writeFileAtomic } from "../atomic.ts";
import type { UpkeepPlan, UpkeepStep } from "./budget-upkeep.ts";
import { findBuildOutput, sizeOf, type DiskUse, type WorkspaceTask } from "./janitor.ts";
import { isEngineProcess, type ProcessInfo } from "./process-reaper.ts";
import { inUse } from "./space-maker.ts";

const GB = 1024 ** 3;

export interface DiskRungStep {
  rung: number;
  name: string;
  freeBelow: number;
  orBytesBelow?: number;
}

export const DISK_RUNGS: readonly DiskRungStep[] = [
  { rung: 1, name: "tidy", freeBelow: 0.35 },
  { rung: 2, name: "sweep", freeBelow: 0.25, orBytesBelow: 5 * GB },
  { rung: 3, name: "move", freeBelow: 0.15 },
  { rung: 4, name: "refuse", freeBelow: 0.10, orBytesBelow: 2 * GB },
  { rung: 5, name: "floor", freeBelow: 0.05, orBytesBelow: GB },
  { rung: 6, name: "emergency", freeBelow: 0.05, orBytesBelow: GB },
];

export function diskRung(disk: DiskUse | null): number {
  if (!disk || disk.totalBytes <= 0) return 0;
  const share = disk.freeBytes / disk.totalBytes;
  return DISK_RUNGS.reduce((reached, step) => (share < step.freeBelow || disk.freeBytes < (step.orBytesBelow ?? 0) ? step.rung : reached), 0);
}

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
export const TIDY_IDLE_MS = DAY_MS;
export const STORE_PRUNE_EVERY_MS = DAY_MS;
export const FULL_PRUNE_EVERY_MS = HOUR_MS;

export function trackedByGit(path: string): boolean {
  const result = spawnSync("git", ["-C", dirname(path), "ls-files", "-z", "--", basename(path)], { timeout: 10_000, maxBuffer: 4096, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, LC_ALL: "C" } });
  if (result.error) return true;
  if (result.status === 128 && /not a git repository/i.test(result.stderr)) return false;
  return result.status !== 0 || result.stdout.length > 0;
}

export function chatIsIdle(chat: WorkspaceTask, now: number, idleMs = TIDY_IDLE_MS): boolean {
  if (chat.busy) return false;
  if (chat.lastActiveAt === null) return chat.closed;
  return chat.lastActiveAt <= now - idleMs;
}

export interface LadderMemory {
  cleared: Record<string, number>;
  prunedAt: number | null;
  emergencyPrunedAt?: number | null;
}

export interface LadderStore {
  load(): LadderMemory;
  save(memory: LadderMemory): void;
}

export function clearedSinceLastTurn(chat: WorkspaceTask, memory: LadderMemory): boolean {
  const at = memory.cleared[chat.dir];
  return at !== undefined && (chat.lastActiveAt ?? 0) <= at;
}

const leastRecentFirst = (a: WorkspaceTask, b: WorkspaceTask) => (a.lastActiveAt ?? 0) - (b.lastActiveAt ?? 0);

export function tidyOrder(chats: readonly WorkspaceTask[], memory: LadderMemory, now: number, idleMs = TIDY_IDLE_MS): WorkspaceTask[] {
  return chats.filter((chat) => chatIsIdle(chat, now, idleMs) && !clearedSinceLastTurn(chat, memory)).sort(leastRecentFirst);
}

const within = (path: string, dir: string) => path === dir || path.startsWith(`${dir}/`);

export function hasLiveWork(chat: WorkspaceTask, live: readonly ProcessInfo[]): boolean {
  return live.some((proc) => !isEngineProcess(proc.argv) && (within(proc.cwd, chat.dir) || proc.argv.includes(chat.dir)));
}

export function fullOrder(chats: readonly WorkspaceTask[], memory: LadderMemory, live: readonly ProcessInfo[], now: number, guardMs: number): WorkspaceTask[] {
  return tidyOrder(chats, memory, now, guardMs).filter((chat) => !hasLiveWork(chat, live));
}

export interface Tidied {
  freed: number;
  cleared: string[];
  chats: number;
  visited: string[];
  done: string[];
}

export function tidyIdleChats(chats: readonly WorkspaceTask[], live: readonly ProcessInfo[], tracked: (path: string) => boolean, enough: () => boolean = () => false, open: readonly string[] = []): Tidied {
  let freed = 0;
  const cleared: string[] = [];
  const visited: string[] = [];
  const done: string[] = [];
  const touched = new Set<string>();
  for (const chat of chats) {
    if (enough()) break;
    visited.push(chat.dir);
    let left = false;
    for (const path of findBuildOutput(chat.dir)) {
      if (inUse(path, [], live) || open.some((file) => within(file, path))) {
        left = true;
        continue;
      }
      if (tracked(path)) continue;
      const bytes = sizeOf(path);
      try {
        rmSync(path, { recursive: true, force: true });
        freed += bytes;
        cleared.push(path);
        touched.add(chat.dir);
      } catch {
        left = true;
      }
    }
    if (!left) done.push(chat.dir);
  }
  return { freed, cleared, chats: touched.size, visited, done };
}

export function memoryStore(): LadderStore {
  let memory: LadderMemory = { cleared: {}, prunedAt: null, emergencyPrunedAt: null };
  return { load: () => memory, save: (next) => { memory = next; } };
}

export function fileLadderStore(file: string): LadderStore {
  return {
    load() {
      try {
        const value = JSON.parse(readFileSync(file, "utf8")) as Partial<LadderMemory>;
        const cleared = value.cleared && typeof value.cleared === "object" && !Array.isArray(value.cleared) ? value.cleared : {};
        const time = (at: unknown) => (typeof at === "number" ? at : null);
        return { cleared: { ...cleared }, prunedAt: time(value.prunedAt), emergencyPrunedAt: time(value.emergencyPrunedAt) };
      } catch {
        return { cleared: {}, prunedAt: null, emergencyPrunedAt: null };
      }
    },
    save(memory) {
      try { writeFileAtomic(file, JSON.stringify(memory), { mode: 0o600 }); } catch {}
    },
  };
}

export interface RebuildableDeps {
  chats(): WorkspaceTask[];
  prepare?: () => Promise<void>;
  live(): ProcessInfo[];
  tracked?: (path: string) => boolean;
  sweepTemp(): { removed: string[]; freed: number };
  pruneCaches(): number | null;
  dropDeleted?: (keepMs: number, now: number) => number;
  openFiles?: () => string[];
  store?: LadderStore;
}

export function pruneDue(memory: LadderMemory, plan: Pick<UpkeepPlan, "level" | "now">): boolean {
  const last = plan.level === "full" ? Math.max(memory.prunedAt ?? Number.NEGATIVE_INFINITY, memory.emergencyPrunedAt ?? Number.NEGATIVE_INFINITY) : memory.prunedAt;
  const every = plan.level === "full" ? FULL_PRUNE_EVERY_MS : STORE_PRUNE_EVERY_MS;
  return last === null || !Number.isFinite(last) || plan.now - last > every;
}

export function rebuildableSteps(deps: RebuildableDeps): UpkeepStep[] {
  const store = deps.store ?? memoryStore();
  return [
    {
      name: "chat temp files",
      area: "other",
      kind: "delete",
      run: () => deps.sweepTemp().freed,
    },
    {
      name: "deleted chats",
      area: "deleted-chats",
      kind: "delete",
      run: (plan) => deps.dropDeleted?.(plan.deletedKeepMs, plan.now) ?? 0,
    },
    {
      name: "rebuildable output",
      area: "dog-folders",
      kind: "delete",
      run: async (plan) => {
        await deps.prepare?.();
        const chats = deps.chats();
        const before = store.load();
        const known = new Set(chats.map((chat) => chat.dir));
        const memory: LadderMemory = { ...before, cleared: Object.fromEntries(Object.entries(before.cleared).filter(([dir]) => known.has(dir))) };
        const live = deps.live();
        const order = plan.level === "full" ? fullOrder(chats, memory, live, plan.now, plan.rebuildableIdleMs) : tidyOrder(chats, memory, plan.now, plan.rebuildableIdleMs);
        const tidied = order.length ? tidyIdleChats(order, live, deps.tracked ?? trackedByGit, plan.enough, deps.openFiles?.() ?? []) : { freed: 0, cleared: [], chats: 0, visited: [], done: [] };
        for (const dir of tidied.done) memory.cleared[dir] = plan.now;
        if (tidied.done.length || Object.keys(memory.cleared).length !== Object.keys(before.cleared).length) store.save(memory);
        return tidied.freed;
      },
    },
    {
      name: "package caches",
      area: "packages-caches",
      kind: "delete",
      run: (plan) => {
        const memory = store.load();
        if (!pruneDue(memory, plan)) return 0;
        const freed = deps.pruneCaches();
        if (freed === null) return 0;
        store.save(plan.level === "full" ? { ...memory, emergencyPrunedAt: plan.now } : { ...memory, prunedAt: plan.now });
        return freed;
      },
    },
  ];
}
