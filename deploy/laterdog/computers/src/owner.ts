import type { Tier } from "./gateway";

const KEY_SHA256 = /^[0-9a-f]{64}$/;
export const OWNER_KNOWN_MS = 5 * 60_000;
const KNOWN_KEYS = 1_000;

type Known = { owner: boolean; until: number };
const knownByEnv = new WeakMap<object, Map<string, Known>>();

export function ownerKeys(env: { OWNER_KEY_SHA256S?: string }): Set<string> {
  return new Set((env.OWNER_KEY_SHA256S ?? "").toLowerCase().split(/[\s,]+/).filter((key) => KEY_SHA256.test(key)));
}

export async function ownerKey(env: { OWNER_KEY_SHA256S?: string }, keySha256: string, tierFor: (keySha256: string) => Promise<Tier | null>): Promise<boolean> {
  if (ownerKeys(env).has(keySha256)) return true;
  let known = knownByEnv.get(env);
  if (!known) knownByEnv.set(env, known = new Map());
  const now = Date.now();
  const hit = known.get(keySha256);
  if (hit && now < hit.until) return hit.owner;
  let owner: boolean;
  try {
    owner = (await tierFor(keySha256)) === "owner";
  } catch {
    return false;
  }
  if (known.size >= KNOWN_KEYS) known.clear();
  known.set(keySha256, { owner, until: now + OWNER_KNOWN_MS });
  return owner;
}
