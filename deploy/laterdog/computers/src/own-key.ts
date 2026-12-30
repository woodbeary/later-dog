import type { Refusal } from "./auth";
import type { UsageKind } from "./decide";
import type { Tier } from "./gateway";

const PAID_FOR_EVERY_KEY: ReadonlySet<UsageKind> = new Set(["decisions", "screen_checks"]);

export const OWN_KEY_REQUIRED: Refusal = {
  status: 403,
  code: "own_key_required",
  message: "later.dog does not include AI. Use your own: sign in to Claude, ChatGPT, Grok or Cursor, or add your own API key.",
};

export function includesAi(env: Env, tier: Tier | null): boolean {
  return tier === "owner" || tier === "plan" || env.AI_FOR_FREE_KEYS === "1";
}

export function needsOwnKey(env: Env, tier: Tier, kind: UsageKind): boolean {
  return !includesAi(env, tier) && !PAID_FOR_EVERY_KEY.has(kind);
}
