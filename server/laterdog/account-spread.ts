import { createHash } from "node:crypto";

export const NEARLY_EMPTY_PERCENT = 5;
export const SPREAD_GAP_PERCENT = 25;

export function roomTier(left: number | undefined): 0 | 1 | 2 {
  if (left === undefined) return 1;
  return left > NEARLY_EMPTY_PERCENT ? 0 : 2;
}

export interface SpreadRoom {
  id: string;
  left: number;
}

function unit(thread: string, id: string): number {
  const bytes = createHash("sha256").update(`${thread}\0${id}`).digest();
  return (bytes.readUInt32BE(0) + 1) / 4_294_967_297;
}

export function spreadPick(thread: string, rooms: readonly SpreadRoom[]): string | undefined {
  let best: { id: string; score: number } | undefined;
  for (const room of rooms) {
    const score = -Math.log(unit(thread, room.id)) / Math.max(room.left, 1);
    if (!best || score < best.score || (score === best.score && room.id < best.id)) best = { id: room.id, score };
  }
  return best?.id;
}
