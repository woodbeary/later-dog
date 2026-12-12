import { statfsSync } from "node:fs";

export const TRANSFER_SPACE_MARGIN = 256 * 1024 ** 2;

export interface HomeWorkRoom {
  left(): number | null;
  refused(line: string): void;
  elsewhere?(path: string): boolean;
}

let homeWorkRoom: HomeWorkRoom | null = null;

export function useHomeWorkRoom(room: HomeWorkRoom | null): void {
  homeWorkRoom = room;
}

export function homeWorkRoomLeft(path?: string): number | null {
  if (!homeWorkRoom || (path !== undefined && homeWorkRoom.elsewhere?.(path))) return null;
  return homeWorkRoom.left();
}

export function noteHomeWorkRefused(line: string): void {
  homeWorkRoom?.refused(line);
}

export function freeVolumeBytes(path: string): number {
  const disk = statfsSync(path, { bigint: true });
  const free = disk.bavail * disk.bsize;
  return free > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(free);
}

export function totalVolumeBytes(path: string): number {
  const disk = statfsSync(path, { bigint: true });
  const total = disk.blocks * disk.bsize;
  return total > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(total);
}
