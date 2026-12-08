import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

export const CHECKOUT_LOCK = "checkout.lock";
export const CHECKOUT_HOLDER = "checkout.holder.json";
export const LOCK_CONFLICT_EXIT = 74;
export const LOCK_TRY_SECONDS = 15;
export const BUSY_PREFIX = "Another checkout still holds this working folder: ";

export interface LockHolder {
  pid: number;
  program: string;
  action: string;
  startedAt: number;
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

export function removeHolder(dir: string, pid: number): void {
  const held = readHolder(dir);
  if (held && held.pid !== pid) return;
  rmSync(join(dir, CHECKOUT_HOLDER), { force: true });
}

export function readHolder(dir: string): LockHolder | null {
  try {
    const value = JSON.parse(readFileSync(join(dir, CHECKOUT_HOLDER), "utf8")) as Partial<LockHolder>;
    if (!Number.isSafeInteger(value.pid) || value.pid! <= 1 || typeof value.program !== "string" || typeof value.action !== "string" || !Number.isFinite(value.startedAt)) return null;
    return { pid: value.pid!, program: programName(value.program), action: value.action.replace(/[^a-z-]/g, "").slice(0, 24), startedAt: value.startedAt! };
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
