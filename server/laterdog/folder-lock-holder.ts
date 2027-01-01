import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

export const CHECKOUT_LOCK = "checkout.lock";
export const CHECKOUT_HOLDER = "checkout.holder.json";
export const LOCK_CONFLICT_EXIT = 74;
export const LOCK_TRY_SECONDS = 15;
export const BUSY_PREFIX = "Another checkout still holds this working folder: ";
export const FOLDER_TIMEOUT_PREFIX = "Working folder synchronization timed out";
export const STALE_HOLDER_MS = 5 * 60_000;
export const STALE_RECLAIM_GRACE_MS = 2_000;
export const ACTIVE_APPLY_WINDOW_MS = 60_000;

const FOLDER_TOOL_NAMES = new Set(["helper-native", "laterdog-folder", "helper.mjs", "engine-folder-cli.ts", "engine-folder-cli.js"]);
const LOCKED_ACTIONS = new Set(["locked", "save-locked"]);
const UPDATE_PREFIX = ".laterdog-work-update-";

export interface LockHolder {
  pid: number;
  program: string;
  action: string;
  startedAt: number;
  updatedAt?: number;
}

export interface ReclaimOptions {
  maxHoldMs?: number;
  graceMs?: number;
  killWaitMs?: number;
  pollMs?: number;
  now?: () => number;
  alive?: (pid: number) => boolean;
  verifyProcess?: (pid: number, holder: LockHolder, folderPath?: string) => boolean;
  isApplying?: (folderPath: string, now: number) => boolean;
  signal?: (pid: number, sig: NodeJS.Signals) => void;
}

export type ReclaimResult =
  | { status: "none" }
  | { status: "dead-record"; holder: LockHolder }
  | { status: "healthy"; holder: LockHolder }
  | { status: "applying"; holder: LockHolder }
  | { status: "unverified"; holder: LockHolder }
  | { status: "reclaimed"; holder: LockHolder; forced: boolean }
  | { status: "still-alive"; holder: LockHolder };

export function staleHolderMs(env: NodeJS.ProcessEnv = process.env): number {
  const configured = Number(env.LATERDOG_FOLDER_MAX_HOLD_MS);
  return Number.isFinite(configured) && configured > 0 ? configured : STALE_HOLDER_MS;
}

export function checkoutLockArgs(lockFile: string, waitSeconds: number, command: readonly string[]): string[] {
  return ["--exclusive", "--close", "--timeout", String(waitSeconds), "--conflict-exit-code", String(LOCK_CONFLICT_EXIT), lockFile, ...command];
}

export function lockTrySeconds(remainingMs: number): number {
  return Math.max(1, Math.min(LOCK_TRY_SECONDS, Math.ceil(remainingMs / 1000)));
}

export function programName(path: string): string {
  const name = basename(path).replace(/[^A-Za-z0-9._+-]/g, "").slice(0, 40);
  return name || "unknown";
}

export function holderNow(action: string, now = Date.now()): LockHolder {
  return { pid: process.pid, program: programName(process.execPath), action, startedAt: now };
}

export function writeHolder(dir: string, holder: LockHolder): void {
  const file = join(dir, CHECKOUT_HOLDER);
  const temporary = `${file}.${holder.pid}`;
  try {
    writeFileSync(temporary, JSON.stringify(holder) + "\n", { mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  renameSync(temporary, file);
}

export function touchHolder(dir: string, holder: LockHolder, now = Date.now()): void {
  const held = readHolder(dir);
  if (!held || held.pid !== holder.pid) return;
  writeHolder(dir, { ...holder, updatedAt: now });
}

export function removeHolder(dir: string, pid: number): void {
  const held = readHolder(dir);
  if (held && held.pid !== pid) return;
  rmSync(join(dir, CHECKOUT_HOLDER), { force: true });
}

export function readHolder(dir: string): LockHolder | null {
  try {
    const value = JSON.parse(readFileSync(join(dir, CHECKOUT_HOLDER), "utf8")) as Partial<LockHolder>;
    if (!Number.isSafeInteger(value.pid) || value.pid! <= 1 || typeof value.program !== "string" || typeof value.action !== "string" || !Number.isFinite(value.startedAt)) return null;
    const updatedAt = typeof value.updatedAt === "number" && Number.isFinite(value.updatedAt) ? value.updatedAt : undefined;
    return {
      pid: value.pid!,
      program: programName(value.program),
      action: value.action.replace(/[^a-z-]/g, "").slice(0, 24),
      startedAt: value.startedAt!,
      ...(updatedAt !== undefined ? { updatedAt } : {}),
    };
  } catch {
    return null;
  }
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function liveHolder(dir: string, alive: (pid: number) => boolean = pidAlive): LockHolder | null {
  const holder = readHolder(dir);
  return holder && alive(holder.pid) ? holder : null;
}

export function isHolderStale(holder: LockHolder, now = Date.now(), maxHoldMs = staleHolderMs()): boolean {
  return now - holder.startedAt >= maxHoldMs;
}

export function isFolderHolderCommand(args: readonly string[], holder: LockHolder, folderPath?: string): boolean {
  if (!LOCKED_ACTIONS.has(holder.action)) return false;
  if (!args.includes(holder.action)) return false;
  if (!args.some((arg) => FOLDER_TOOL_NAMES.has(basename(arg)))) return false;
  if (folderPath && !args.includes(folderPath)) return false;
  return true;
}

export function readProcessArgs(pid: number): string[] | null {
  if (process.platform === "linux") {
    try {
      const raw = readFileSync(`/proc/${pid}/cmdline`, "utf8");
      if (!raw) return null;
      return raw.split("\0").filter(Boolean);
    } catch {
      return null;
    }
  }
  if (process.platform === "darwin") {
    try {
      const line = execFileSync("ps", ["-p", String(pid), "-ww", "-o", "args="], { encoding: "utf8", timeout: 2_000 }).trim();
      return line ? line.split(/\s+/) : null;
    } catch {
      return null;
    }
  }
  return null;
}

export function isFolderHolderProcess(pid: number, holder: LockHolder, folderPath?: string): boolean {
  const args = readProcessArgs(pid);
  if (!args) return false;
  if (isFolderHolderCommand(args, holder, folderPath)) return true;
  if (process.platform === "darwin" && folderPath && folderPath.includes(" ")) {
    const joined = args.join(" ");
    return isFolderHolderCommand(args, holder) && joined.includes(folderPath);
  }
  return false;
}

export function hasActiveApply(folderPath: string, now = Date.now(), windowMs = ACTIVE_APPLY_WINDOW_MS): boolean {
  const parent = dirname(folderPath);
  let names: string[];
  try {
    names = readdirSync(parent);
  } catch {
    return false;
  }
  for (const name of names) {
    if (!name.startsWith(UPDATE_PREFIX)) continue;
    const recovery = join(parent, name, "recovery.json");
    try {
      const info = statSync(recovery);
      if (now - info.mtimeMs > windowMs) continue;
      const parsed = JSON.parse(readFileSync(recovery, "utf8")) as { folder?: unknown };
      if (parsed.folder === folderPath) return true;
    } catch {}
  }
  return false;
}

async function waitForExit(pid: number, alive: (pid: number) => boolean, budgetMs: number, pollMs: number): Promise<boolean> {
  const deadline = Date.now() + budgetMs;
  while (alive(pid)) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  return true;
}

export async function reclaimStaleLock(dir: string, folderPath: string, options: ReclaimOptions = {}): Promise<ReclaimResult> {
  const holder = readHolder(dir);
  if (!holder) return { status: "none" };
  const alive = options.alive ?? pidAlive;
  if (!alive(holder.pid)) {
    removeHolder(dir, holder.pid);
    return { status: "dead-record", holder };
  }
  const now = options.now ?? Date.now;
  const maxHoldMs = options.maxHoldMs ?? staleHolderMs();
  if (holder.pid === process.pid || !isHolderStale(holder, now(), maxHoldMs)) return { status: "healthy", holder };
  if ((options.isApplying ?? hasActiveApply)(folderPath, now())) return { status: "applying", holder };
  if (!(options.verifyProcess ?? isFolderHolderProcess)(holder.pid, holder, folderPath)) return { status: "unverified", holder };
  const sendSignal = options.signal ?? ((pid: number, sig: NodeJS.Signals) => { process.kill(pid, sig); });
  const pollMs = Math.max(5, options.pollMs ?? 25);
  const graceMs = Math.max(0, options.graceMs ?? STALE_RECLAIM_GRACE_MS);
  const killWaitMs = Math.max(0, options.killWaitMs ?? 500);
  try {
    sendSignal(holder.pid, "SIGTERM");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") return { status: "still-alive", holder };
  }
  let forced = false;
  if (!await waitForExit(holder.pid, alive, graceMs, pollMs)) {
    forced = true;
    try {
      sendSignal(holder.pid, "SIGKILL");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") return { status: "still-alive", holder };
    }
    if (!await waitForExit(holder.pid, alive, killWaitMs, pollMs)) return { status: "still-alive", holder };
  }
  removeHolder(dir, holder.pid);
  return { status: "reclaimed", holder, forced };
}

export function clockTime(at: number): string {
  const date = new Date(at);
  const hours = date.getUTCHours();
  const minutes = String(date.getUTCMinutes()).padStart(2, "0");
  return `${hours % 12 || 12}:${minutes} ${hours < 12 ? "AM" : "PM"} UTC`;
}

export function holderPhrase(holder: LockHolder | null, now = Date.now()): string {
  if (!holder) return "no live holder is recorded";
  const minutes = Math.max(0, Math.floor((now - holder.startedAt) / 60_000));
  return `held by ${holder.program} since ${clockTime(holder.startedAt)} (pid ${holder.pid}, ${holder.action}, ${minutes} min)`;
}

export function busyMessage(path: string, holder: LockHolder | null, now = Date.now()): string {
  return `${BUSY_PREFIX}${path}; ${holderPhrase(holder, now)}`;
}
