import type { UpkeepStep } from "./budget-upkeep.ts";
import { roomToBringBack, upkeepNeedBytes, type HomeSpace } from "./disk-budget.ts";

const MB = 1024 ** 2;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export interface ArchiveSweep {
  ageMs: number;
  sessionAgeMs: number;
  byteLimit: number;
  sessionByteLimit: number;
  threadLimit: number;
  quietMs: number;
  everyMs: number;
}

export const LEAST_IDLE_MS = 30 * MINUTE;
export const LEAST_SESSION_IDLE_MS = HOUR;
export const LEAST_PASS_BYTES = 64 * MB;

export const CALM_SWEEP: ArchiveSweep = {
  ageMs: 24 * HOUR, sessionAgeMs: 72 * HOUR, byteLimit: 64 * MB, sessionByteLimit: 128 * MB, threadLimit: 100, quietMs: 30 * MINUTE, everyMs: 5 * MINUTE,
};

export const FULL_SWEEP: ArchiveSweep = {
  ageMs: LEAST_IDLE_MS, sessionAgeMs: LEAST_SESSION_IDLE_MS, byteLimit: Infinity, sessionByteLimit: Infinity, threadLimit: Infinity, quietMs: 10 * MINUTE, everyMs: 30_000,
};

export function archiveSweep(space: HomeSpace | null): ArchiveSweep {
  if (!space || space.level === "room") return CALM_SWEEP;
  if (space.level === "full") return FULL_SWEEP;
  const target = Math.max(LEAST_PASS_BYTES, upkeepNeedBytes(space));
  return { ageMs: LEAST_IDLE_MS, sessionAgeMs: LEAST_SESSION_IDLE_MS, byteLimit: target, sessionByteLimit: target, threadLimit: 1000, quietMs: 10 * MINUTE, everyMs: MINUTE };
}

export interface WorkFolderSweep {
  idleMs: number;
  byteLimit: number;
  minBytes: number;
  minFiles: number;
}

const WORTH_MOVING = { minBytes: 5 * MB, minFiles: 200 };

export const CALM_WORK_FOLDERS: WorkFolderSweep = { idleMs: 14 * DAY, byteLimit: 256 * MB, ...WORTH_MOVING };
export const FULL_WORK_FOLDERS: WorkFolderSweep = { idleMs: LEAST_IDLE_MS, byteLimit: Infinity, ...WORTH_MOVING };

export function workFolderSweep(space: HomeSpace | null): WorkFolderSweep {
  if (!space || space.level === "room") return CALM_WORK_FOLDERS;
  if (space.level === "full") return FULL_WORK_FOLDERS;
  return { idleMs: LEAST_IDLE_MS, byteLimit: Math.max(LEAST_PASS_BYTES, upkeepNeedBytes(space)), ...WORTH_MOVING };
}

export function roomFor(space: HomeSpace | null, bytes: number): boolean {
  return roomToBringBack(space, bytes);
}

export function roomToRestore(space: HomeSpace | null): boolean {
  return roomFor(space, 0);
}

export const FIRST_SWEEP_MS = MINUTE;
export const SWEEP_CHECK_MS = 15_000;
export const LEAST_ARCHIVE_SWEEP_MS = 50;

export function archiveFirstSweepMs(env: NodeJS.ProcessEnv = process.env): number {
  const override = Number(env.LATERDOG_ARCHIVE_SWEEP_FIRST_MS);
  return override > 0 ? Math.max(LEAST_ARCHIVE_SWEEP_MS, override) : FIRST_SWEEP_MS;
}

export function archiveSweepCheckMs(env: NodeJS.ProcessEnv = process.env): number {
  const override = Number(env.LATERDOG_ARCHIVE_SWEEP_CHECK_MS);
  return override > 0 ? Math.max(LEAST_ARCHIVE_SWEEP_MS, override) : SWEEP_CHECK_MS;
}

export interface ArchiveSweepsDeps {
  scan(): Promise<void>;
  space(): HomeSpace | null;
  warn?(line: string): void;
  now?: () => number;
  firstSweepMs?: number;
  checkMs?: number;
}

export function startArchiveSweeps(deps: ArchiveSweepsDeps): () => void {
  const now = deps.now ?? Date.now;
  let rested = now() - CALM_SWEEP.everyMs + (deps.firstSweepMs ?? archiveFirstSweepMs());
  let running = false;
  const check = () => {
    if (running || now() - rested < CALM_SWEEP.everyMs) return;
    const space = deps.space();
    if (space && space.level !== "room") return;
    running = true;
    void deps.scan().catch(() => deps.warn?.("[log archive] scan deferred")).finally(() => {
      running = false;
      rested = now();
    });
  };
  const timer = setInterval(check, deps.checkMs ?? archiveSweepCheckMs());
  timer.unref();
  return () => clearInterval(timer);
}

export interface ArchivedTotals {
  archivedBytes: number;
  sessionBytes: number;
}

export interface MovableLogs {
  scan(): Promise<void>;
  status(): ArchivedTotals;
}

export interface MovableFolders {
  sweep(): Promise<number>;
}

export async function archiveScanThenSweep(logs: Pick<MovableLogs, "scan"> | null, folders: MovableFolders | null, warn: (line: string) => void = () => {}): Promise<void> {
  try { await logs?.scan(); } catch (error) { warn(`[log archive] scan deferred: ${error instanceof Error ? error.message : String(error)}`); }
  try { await folders?.sweep(); } catch (error) { warn(`[work folders] sweep deferred: ${error instanceof Error ? error.message : String(error)}`); }
}

export function archiveMoveSteps(logs: MovableLogs | null, folders: MovableFolders | null): UpkeepStep[] {
  const steps: UpkeepStep[] = [];
  if (logs) {
    steps.push({
      name: "logs and engine sessions to storage",
      area: "engine-sessions",
      kind: "move",
      run: async () => {
        const before = logs.status();
        await logs.scan();
        const after = logs.status();
        return Math.max(0, after.archivedBytes - before.archivedBytes) + Math.max(0, after.sessionBytes - before.sessionBytes);
      },
    });
  }
  if (folders) steps.push({ name: "work folders to storage", area: "dog-folders", kind: "move", run: () => folders.sweep() });
  return steps;
}
