import { lstatSync, readdirSync, statfsSync } from "node:fs";
import { join } from "node:path";
import { HOME_SERVER_LOG_DIR } from "./home-server-log.ts";
import { DIAGNOSTICS_DIR } from "./diagnostics-journal.ts";
import { HOME_FATAL_REPORTS_DIR, HOME_HEALTH_FILE } from "./home-health-log.ts";
import { diskUse, sizeOf, type DiskUse } from "./janitor.ts";
import { readSaveStatus, SAVE_STATUS_FRESH_MS, type SaveStatus } from "./save-status.ts";

const MIB = 1024 ** 2;
const GIB = 1024 ** 3;

export const INTEGRITY_SLICE_BYTES = 256 * MIB;
export const ENGINE_SLICE_BYTES = 256 * MIB;
export const RESTORE_SLICE_BYTES = 512 * MIB;
export const SAVE_SLICE_MAX_BYTES = GIB;
export const RESERVE_MAX_BYTES = INTEGRITY_SLICE_BYTES + ENGINE_SLICE_BYTES + RESTORE_SLICE_BYTES + SAVE_SLICE_MAX_BYTES;
export const IMAGE_BYTES = 1_300_000_000;
export const TIGHT_SHARE = 0.25;
export const FULL_SHARE = 0.01;
export const FULL_MIN_BYTES = 64 * MIB;
export const TRIGGER_MAX_BYTES = 512 * MIB;
export const TRIGGER_SHARE = 0.025;
export const QUOTA_SHARE = 1 / 8;
export const QUOTA_MIN_BYTES = 512 * MIB;
export const QUOTA_MAX_BYTES = 4 * GIB;
export const ATTACHMENTS_BUDGET_MAX_BYTES = 2 * GIB;
export const OWN_FILES_EVERY_MS = 60_000;
export const SAVE_DIP_WINDOW_MS = 90_000;
export const FREE_SAMPLE_BUCKET_MS = 1_000;
export const SAVE_SLICE_HOLD_MS = 6 * 60 * 60_000;

export type SpaceLevel = "room" | "tight" | "full";
export const SPACE_LEVELS: readonly SpaceLevel[] = ["room", "tight", "full"];

export function levelRank(level: SpaceLevel): number {
  return SPACE_LEVELS.indexOf(level);
}

export interface Reserve {
  integrityBytes: number;
  engineBytes: number;
  restoreBytes: number;
  saveBytes: number;
  totalBytes: number;
  maxBytes: number;
}

export interface HomeSpace {
  at: number;
  totalBytes: number;
  freeBytes: number;
  systemBytes: number;
  ownBytes: number;
  reserve: Reserve;
  workBytes: number;
  saveCopyBytes: number;
  pendingRestoreBytes: number;
  allowanceLeft: number;
  level: SpaceLevel;
  tightBelowBytes: number;
  fullAtBytes: number;
  goalBytes: number;
  triggerBytes: number;
  quotaBytes: number;
}

export interface SpaceInputs {
  at: number;
  disk: DiskUse;
  systemBytes: number;
  ownBytes: number;
  saveSliceBytes: number;
  saveCopyBytes: number;
  pendingRestoreBytes: number;
}

const whole = (bytes: number) => (Number.isFinite(bytes) ? Math.max(0, Math.floor(bytes)) : 0);

export function reserveFor(saveSliceBytes: number): Reserve {
  const saveBytes = Math.min(SAVE_SLICE_MAX_BYTES, whole(saveSliceBytes));
  return {
    integrityBytes: INTEGRITY_SLICE_BYTES,
    engineBytes: ENGINE_SLICE_BYTES,
    restoreBytes: RESTORE_SLICE_BYTES,
    saveBytes,
    totalBytes: INTEGRITY_SLICE_BYTES + ENGINE_SLICE_BYTES + RESTORE_SLICE_BYTES + saveBytes,
    maxBytes: RESERVE_MAX_BYTES,
  };
}

export function workAllowance(totalBytes: number, systemBytes: number, reserve: Reserve, ownBytes: number): number {
  return Math.max(0, whole(totalBytes) - whole(systemBytes) - reserve.totalBytes - whole(ownBytes));
}

export function tightMarkBytes(workBytes: number): number {
  return Math.floor(TIGHT_SHARE * Math.max(0, workBytes));
}

export function fullMarkBytes(workBytes: number): number {
  return Math.max(FULL_MIN_BYTES, Math.floor(FULL_SHARE * Math.max(0, workBytes)));
}

export function spaceLevel(allowanceLeft: number, workBytes: number): SpaceLevel {
  if (allowanceLeft <= fullMarkBytes(workBytes)) return "full";
  return allowanceLeft < tightMarkBytes(workBytes) ? "tight" : "room";
}

export function triggerBytes(totalBytes: number): number {
  return Math.min(TRIGGER_MAX_BYTES, Math.floor(TRIGGER_SHARE * Math.max(0, totalBytes)));
}

export function upkeepGoalBytes(workBytes: number, totalBytes: number): number {
  return tightMarkBytes(workBytes) + triggerBytes(totalBytes);
}

export function chatQuota(workBytes: number): number {
  return Math.min(QUOTA_MAX_BYTES, Math.max(QUOTA_MIN_BYTES, Math.floor(QUOTA_SHARE * Math.max(0, workBytes))));
}

export type BudgetArea =
  | "engine-sessions" | "dog-folders" | "packages-caches" | "programs" | "attachments" | "conversation-logs"
  | "checkpoints" | "tool-results" | "deleted-chats" | "browser" | "other";

export type Eviction = "move" | "delete" | "keep";

export interface AreaBudget {
  area: BudgetArea;
  label: string;
  share: number;
  budgetBytes: number;
  eviction: Eviction;
}

const AREAS: ReadonlyArray<Omit<AreaBudget, "budgetBytes"> & { capBytes?: number }> = [
  { area: "engine-sessions", label: "Saved engine sessions", share: 0.20, eviction: "move" },
  { area: "dog-folders", label: "Dogs' work folders", share: 0.26, eviction: "move" },
  { area: "packages-caches", label: "Downloaded packages and caches", share: 0.08, eviction: "delete" },
  { area: "programs", label: "Installed programs", share: 0.09, eviction: "keep" },
  { area: "attachments", label: "Files shared in chats", share: 0.07, eviction: "keep", capBytes: ATTACHMENTS_BUDGET_MAX_BYTES },
  { area: "conversation-logs", label: "Conversation logs", share: 0.04, eviction: "move" },
  { area: "checkpoints", label: "Saved checkpoints", share: 0.04, eviction: "keep" },
  { area: "tool-results", label: "Saved tool results", share: 0.02, eviction: "keep" },
  { area: "deleted-chats", label: "Deleted chats' files", share: 0.02, eviction: "delete" },
  { area: "browser", label: "Web browser data", share: 0.02, eviction: "keep" },
  { area: "other", label: "Everything else dogs made", share: 0.06, eviction: "delete" },
];

export const BUDGET_AREAS: readonly BudgetArea[] = AREAS.map((entry) => entry.area);

export function areaBudgets(workBytes: number): AreaBudget[] {
  const work = Math.max(0, workBytes);
  return AREAS.map(({ capBytes, ...entry }) => ({ ...entry, budgetBytes: Math.min(capBytes ?? Infinity, Math.floor(entry.share * work)) }));
}

const BREAKDOWN_AREAS: Readonly<Record<string, BudgetArea | null>> = {
  "engine-sessions": "engine-sessions",
  workspaces: "dog-folders",
  "dog-folders": "dog-folders",
  "dogs-other": "dog-folders",
  "home-projects": "dog-folders",
  packages: "packages-caches",
  caches: "packages-caches",
  programs: "programs",
  attachments: "attachments",
  "conversation-logs": "conversation-logs",
  checkpoints: "checkpoints",
  "tool-results": "tool-results",
  "deleted-chats": "deleted-chats",
  browser: "browser",
  database: null,
};

export function budgetAreaOf(breakdownArea: string): BudgetArea | null {
  return breakdownArea in BREAKDOWN_AREAS ? BREAKDOWN_AREAS[breakdownArea]! : "other";
}

export function areaUse(entries: ReadonlyArray<{ area: string; bytes: number; within?: string }>): Partial<Record<BudgetArea, number>> {
  const use: Partial<Record<BudgetArea, number>> = {};
  for (const entry of entries) {
    if (entry.within) continue;
    const area = budgetAreaOf(entry.area);
    if (area) use[area] = (use[area] ?? 0) + whole(entry.bytes);
  }
  return use;
}

export function spaceFrom(inputs: SpaceInputs): HomeSpace {
  const totalBytes = whole(inputs.disk.totalBytes);
  const freeBytes = whole(inputs.disk.freeBytes);
  const reserve = reserveFor(inputs.saveSliceBytes);
  const workBytes = workAllowance(totalBytes, inputs.systemBytes, reserve, inputs.ownBytes);
  const saveCopyBytes = whole(inputs.saveCopyBytes);
  const pendingRestoreBytes = whole(inputs.pendingRestoreBytes);
  const allowanceLeft = freeBytes + Math.min(saveCopyBytes, reserve.saveBytes) - reserve.totalBytes - pendingRestoreBytes;
  return {
    at: inputs.at,
    totalBytes,
    freeBytes,
    systemBytes: whole(inputs.systemBytes),
    ownBytes: whole(inputs.ownBytes),
    reserve,
    workBytes,
    saveCopyBytes,
    pendingRestoreBytes,
    allowanceLeft,
    level: spaceLevel(allowanceLeft, workBytes),
    tightBelowBytes: tightMarkBytes(workBytes),
    fullAtBytes: fullMarkBytes(workBytes),
    goalBytes: upkeepGoalBytes(workBytes, totalBytes),
    triggerBytes: triggerBytes(totalBytes),
    quotaBytes: chatQuota(workBytes),
  };
}

export function upkeepNeedBytes(space: HomeSpace): number {
  return Math.max(0, space.goalBytes - space.allowanceLeft);
}

export function wholeVacuumAllowed(space: HomeSpace | null): boolean {
  return space !== null && space.level !== "room";
}

export function roomToBringBack(space: HomeSpace | null, bytes: number): boolean {
  return !space || space.allowanceLeft + space.reserve.restoreBytes - whole(bytes) >= 0;
}

const gb = (bytes: number) => `${(bytes / GIB).toFixed(1)} GB`;

export function spaceLine(space: HomeSpace): string {
  return `laterdog home: work space ${space.level}, ${gb(Math.max(0, space.allowanceLeft))} of ${gb(space.workBytes)} left (${gb(space.freeBytes)} free of ${gb(space.totalBytes)}, ${gb(space.reserve.totalBytes)} kept for later.dog)`;
}

const OWN_DATABASE = /\.(?:db|sqlite3?)(?:-wal|-shm|-journal)?$/;

function blocksOf(path: string): number {
  try {
    const info = lstatSync(path);
    return info.isFile() ? info.blocks * 512 : 0;
  } catch {
    return 0;
  }
}

export function ownFilesBytes(dataDir: string): number {
  let names: string[] = [];
  try { names = readdirSync(dataDir); } catch { return 0; }
  const databases = names.filter((name) => OWN_DATABASE.test(name)).reduce((sum, name) => sum + blocksOf(join(dataDir, name)), 0);
  const folders = [HOME_SERVER_LOG_DIR, DIAGNOSTICS_DIR, HOME_FATAL_REPORTS_DIR].reduce((sum, name) => sum + sizeOf(join(dataDir, name)), 0);
  return databases + folders + blocksOf(join(dataDir, HOME_HEALTH_FILE));
}

export function systemBytesOf(dataDir: string, root = "/"): number {
  try {
    const system = statfsSync(root);
    const data = statfsSync(dataDir);
    return system.type === data.type && system.blocks === data.blocks && system.bsize === data.bsize ? IMAGE_BYTES : 0;
  } catch {
    return 0;
  }
}

export interface HomeSpaceDeps {
  dataDir: string;
  disk?: () => DiskUse | null;
  saveStatus?: () => SaveStatus | null;
  pendingRestoreBytes?: () => number;
  systemBytes?: () => number;
  ownBytes?: () => number;
  now?: () => number;
  ownEveryMs?: number;
}

export interface HomeSpaceReader {
  read(): HomeSpace | null;
  last(): HomeSpace | null;
}

export function createHomeSpace(deps: HomeSpaceDeps): HomeSpaceReader {
  const now = deps.now ?? Date.now;
  const disk = deps.disk ?? (() => diskUse(deps.dataDir));
  const saveStatus = deps.saveStatus ?? (() => readSaveStatus());
  const everyMs = deps.ownEveryMs ?? OWN_FILES_EVERY_MS;
  let system: number | null = null;
  let own = { at: Number.NEGATIVE_INFINITY, bytes: 0 };
  let saveCopies: Array<{ startedAt: number; at: number; bytes: number }> = [];
  let samples: Array<{ at: number; freeBytes: number }> = [];
  let last: HomeSpace | null = null;
  const saveSliceAt = (at: number, status: SaveStatus | null): number => {
    if ((status?.state === "saving" || status?.state === "saved") && status.heldOnDiskBytes > 0) {
      const same = saveCopies.find((copy) => copy.startedAt === status.startedAt);
      const bytes = status.state === "saved" || !same ? status.heldOnDiskBytes : Math.max(same.bytes, status.heldOnDiskBytes);
      saveCopies = [...saveCopies.filter((copy) => copy !== same), { startedAt: status.startedAt, at, bytes }];
    }
    const held = saveCopies.filter((copy) => at - copy.at < SAVE_SLICE_HOLD_MS);
    saveCopies = held.length ? held : saveCopies.slice(-1);
    return saveCopies.reduce((most, copy) => Math.max(most, copy.bytes), 0);
  };
  return {
    read() {
      const reading = disk();
      if (!reading || reading.totalBytes <= 0) return null;
      const at = now();
      system ??= (deps.systemBytes ?? (() => systemBytesOf(deps.dataDir)))();
      if (at - own.at >= everyMs) own = { at, bytes: (deps.ownBytes ?? (() => ownFilesBytes(deps.dataDir)))() };
      samples = samples.filter((sample) => at - sample.at < SAVE_DIP_WINDOW_MS && sample.at <= at);
      const newest = samples.at(-1);
      if (newest && at - newest.at < FREE_SAMPLE_BUCKET_MS) newest.freeBytes = Math.max(newest.freeBytes, reading.freeBytes);
      else samples.push({ at, freeBytes: reading.freeBytes });
      const settled = samples.reduce((most, sample) => Math.max(most, sample.freeBytes), 0);
      const status = saveStatus();
      const saveSlice = saveSliceAt(at, status);
      const copying = status?.state === "saving" && Math.abs(at - status.updatedAt) <= SAVE_STATUS_FRESH_MS
        ? Math.min(status.heldOnDiskBytes, Math.max(0, settled - reading.freeBytes))
        : 0;
      last = spaceFrom({ at, disk: reading, systemBytes: system, ownBytes: own.bytes, saveSliceBytes: saveSlice, saveCopyBytes: copying, pendingRestoreBytes: deps.pendingRestoreBytes?.() ?? 0 });
      return last;
    },
    last: () => last,
  };
}

let shared: HomeSpaceReader | null = null;

export function useHomeSpace(reader: HomeSpaceReader | null): void {
  shared = reader;
}

export function homeSpace(): HomeSpace | null {
  return shared ? shared.read() : null;
}
