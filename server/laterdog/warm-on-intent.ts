import type { EngineWarmOutcome } from "../contracts.ts";

export const WARM_INTENT_REPEAT_MS = 45_000;
export const WARM_INTENT_STARTS_PER_MINUTE = 6;
export const WARM_INTENT_AT_ONCE = 2;
const MINUTE_MS = 60_000;
const CHATS_REMEMBERED = 2_000;

export type WarmIntentOutcome = EngineWarmOutcome | "repeat" | "capped" | "unsupported";

export interface WarmIntentLimits {
  repeatMs: number;
  startsPerMinute: number;
  atOnce: number;
}

export interface WarmIntentDeps {
  warm(botId: string, threadId: string): Promise<EngineWarmOutcome> | null;
  prepare?(botId: string, threadId: string): void;
  now?: () => number;
  log?: (line: string) => void;
}

export type WarmIntentCounts = Record<WarmIntentOutcome, number>;

export interface WarmOnIntent {
  intent(person: string, botId: string, threadId: string): Promise<WarmIntentOutcome>;
  counts(): WarmIntentCounts;
}

const DEFAULT_LIMITS: WarmIntentLimits = { repeatMs: WARM_INTENT_REPEAT_MS, startsPerMinute: WARM_INTENT_STARTS_PER_MINUTE, atOnce: WARM_INTENT_AT_ONCE };

export function createWarmOnIntent(deps: WarmIntentDeps, limits: WarmIntentLimits = DEFAULT_LIMITS): WarmOnIntent {
  const now = deps.now ?? Date.now;
  const askedAt = new Map<string, number>();
  const people = new Map<string, { starts: number[]; running: number }>();
  const counts: WarmIntentCounts = { warm: 0, started: 0, busy: 0, unknown: 0, failed: 0, repeat: 0, capped: 0, unsupported: 0 };
  const tally = (outcome: WarmIntentOutcome) => {
    counts[outcome] += 1;
    return outcome;
  };
  const remember = (chat: string, at: number) => {
    askedAt.delete(chat);
    askedAt.set(chat, at);
    for (const [oldest, when] of askedAt) {
      if (askedAt.size <= CHATS_REMEMBERED && at - when < limits.repeatMs) break;
      askedAt.delete(oldest);
    }
  };
  return {
    async intent(person, botId, threadId) {
      const at = now();
      const chat = `${botId}\0${threadId}`;
      const last = askedAt.get(chat);
      if (last !== undefined && at - last < limits.repeatMs) return tally("repeat");
      deps.prepare?.(botId, threadId);
      const own = people.get(person) ?? { starts: [], running: 0 };
      people.set(person, own);
      own.starts = own.starts.filter((started) => at - started < MINUTE_MS);
      if (own.running >= limits.atOnce || own.starts.length >= limits.startsPerMinute) return tally("capped");
      remember(chat, at);
      const pending = deps.warm(botId, threadId);
      if (!pending) return tally("unsupported");
      own.running += 1;
      try {
        const outcome = await pending.catch((): EngineWarmOutcome => "failed");
        if (outcome === "started" || outcome === "failed") own.starts.push(at);
        if (outcome !== "warm") deps.log?.(`[warm-on-intent] ${botId.slice(0, 8)} ${threadId.slice(0, 8)} ${outcome} in ${now() - at} ms`);
        return tally(outcome);
      } finally {
        own.running -= 1;
      }
    },
    counts: () => ({ ...counts }),
  };
}
