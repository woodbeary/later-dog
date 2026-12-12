import type { HomeSpace } from "./disk-budget.ts";
import { homeWorkRoomLeft } from "./volume-space.ts";

const KB = 1024;
const MB = 1024 ** 2;
const GB = 1024 ** 3;

export function sizeWords(bytes: number): string {
  const whole = Number.isFinite(bytes) ? Math.max(0, bytes) : 0;
  if (whole >= GB) return `${(whole / GB).toFixed(1)} GB`;
  if (whole >= MB) return `${Math.round(whole / MB)} MB`;
  return `${whole > 0 ? Math.ceil(whole / KB) : 0} KB`;
}

export function workSpaceLeft(space: HomeSpace): string {
  return sizeWords(space.allowanceLeft);
}

export function fitsOnHome(space: HomeSpace | null, bytes: number): boolean {
  return !space || Math.max(0, bytes) <= space.allowanceLeft;
}

export function roomToAdd(space: HomeSpace | null, chatBytes: number | null = null): number {
  if (!space) return Number.POSITIVE_INFINITY;
  const quotaLeft = chatBytes === null ? Number.POSITIVE_INFINITY : space.quotaBytes - chatBytes;
  return Math.max(0, Math.min(space.allowanceLeft, quotaLeft));
}

export function quotaWords(chatBytes: number, quotaBytes: number): string {
  return `this chat's files on the home hold ${sizeWords(chatBytes)} of its ${sizeWords(quotaBytes)}`;
}

export function noRoomFor(space: HomeSpace | null, bytes: number, what: string): string | null {
  if (!space || fitsOnHome(space, bytes)) return null;
  return `${what} needs ${sizeWords(bytes)} and the home's work space has ${workSpaceLeft(space)} left`;
}

export function homeWriteRefusal(adds: number, path?: string): string | null {
  if (!(adds > 0)) return null;
  const left = homeWorkRoomLeft(path);
  if (left === null || adds <= left) return null;
  return `later.dog refused this: it adds ${sizeWords(adds)} and the home's disk is nearly full, with ${sizeWords(left)} of work space left. Remove what you made and no longer need, or make the file smaller. Do not remove the person's work to make room.`;
}
