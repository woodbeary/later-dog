import { onPool } from "./pool-opener.ts";

export const RECENT_USE_MS = 24 * 60 * 60_000;
export const WORKING_DAY_MS = 10 * 60 * 60_000;
export const WARM_ENGINES_PER_PLACE = 3;
export const POOL_PLACE = "shared engine pool";

export interface KeepWarm {
  personAsked(botId: string, threadId: string, at?: number): void;
  idleMs(threadId: string, fallbackMs: number, now?: number, restedAt?: number): number;
  forget(threadId: string): void;
}

export function createKeepWarm(options: { perPlace?: number; workingDayMs?: number; recentMs?: number; pooled?: (threadId: string) => boolean } = {}): KeepWarm {
  const perPlace = options.perPlace ?? WARM_ENGINES_PER_PLACE;
  const workingDayMs = options.workingDayMs ?? WORKING_DAY_MS;
  const recentMs = options.recentMs ?? RECENT_USE_MS;
  const pooled = options.pooled ?? onPool;
  const chats = new Map<string, { botId: string; at: number }>();
  const placeOf = (threadId: string, botId: string) => pooled(threadId) ? POOL_PLACE : botId;
  const warmUntil = (threadId: string, now: number): number => {
    const chat = chats.get(threadId);
    if (!chat || now - chat.at > recentMs) return 0;
    const place = placeOf(threadId, chat.botId);
    const newer = [...chats].filter(([other, used]) => other !== threadId && used.at > chat.at && now - used.at <= recentMs && placeOf(other, used.botId) === place).length;
    return newer >= perPlace ? 0 : chat.at + workingDayMs;
  };
  return {
    personAsked(botId, threadId, at = Date.now()) {
      chats.set(threadId, { botId, at });
    },
    idleMs(threadId, fallbackMs, now = Date.now(), restedAt = now) {
      return Math.max(0, Math.max(restedAt + fallbackMs, warmUntil(threadId, now)) - now);
    },
    forget(threadId) {
      chats.delete(threadId);
    },
  };
}

export const keepWarm = createKeepWarm();
