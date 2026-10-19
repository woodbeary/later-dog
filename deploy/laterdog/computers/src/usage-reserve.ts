import type { Refusal } from "./auth";
import { AI_TOKENS_PER_DAY, AI_TOKENS_TOTAL_PER_DAY, AI_TRIAL_TOKENS_PER_DAY, GROK_TOKENS_PER_DAY, GROK_TOKENS_TOTAL_PER_DAY, type ChatRequest } from "./ai";
import type { UsageKind } from "./decide";
import type { TrialRegistry } from "./trial-registry";

export const RESERVE_BYTES_PER_TOKEN = 3;
export const SIZE_CHECK_BYTES_PER_TOKEN = 4;
export const IMAGE_TOKENS_ESTIMATE = 2_000;

export type TokenBudget = { kind: UsageKind; perKey: number; perFullKey: number; total: number };

export const AI_BUDGET: TokenBudget = { kind: "ai_tokens", perKey: AI_TRIAL_TOKENS_PER_DAY, perFullKey: AI_TOKENS_PER_DAY, total: AI_TOKENS_TOTAL_PER_DAY };
export const GROK_BUDGET: TokenBudget = { kind: "grok_tokens", perKey: 0, perFullKey: GROK_TOKENS_PER_DAY, total: GROK_TOKENS_TOTAL_PER_DAY };

const IMAGE_DATA_URL = /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/]*={0,2}$/;

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);

function isInlineImage(part: Record<string, unknown>): boolean {
  return part.type === "image_url" && isRecord(part.image_url) && typeof part.image_url.url === "string" && IMAGE_DATA_URL.test(part.image_url.url);
}

function withoutInlineImages(value: unknown, images: { count: number }): unknown {
  if (Array.isArray(value)) return value.map((item) => withoutInlineImages(item, images));
  if (!isRecord(value)) return value;
  if (isInlineImage(value)) {
    images.count += 1;
    return { type: "image_url" };
  }
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, withoutInlineImages(item, images)]));
}

export function promptTokens(request: ChatRequest, bytesPerToken = RESERVE_BYTES_PER_TOKEN): number {
  const images = { count: 0 };
  const text = JSON.stringify(withoutInlineImages(request, images));
  return Math.ceil(new TextEncoder().encode(text).byteLength / bytesPerToken) + images.count * IMAGE_TOKENS_ESTIMATE;
}

export function chatEstimate(request: ChatRequest): { prompt: number; reserve: number } {
  const output = typeof request.max_tokens === "number" ? request.max_tokens : 0;
  return { prompt: promptTokens(request, SIZE_CHECK_BYTES_PER_TOKEN), reserve: promptTokens(request, RESERVE_BYTES_PER_TOKEN) + output };
}

export interface Reservation {
  settle(used: number): Promise<void>;
  refund(): Promise<void>;
}

export async function reserveTokens(
  registry: DurableObjectStub<TrialRegistry>,
  keySha256: string,
  budget: TokenBudget,
  amount: number,
): Promise<{ ok: true; reservation: Reservation } | { ok: false; refusal: Refusal }> {
  const hold = await registry.reserveUsage({ keySha256, amount, ...budget });
  if (!hold.ok) return { ok: false, refusal: hold.refusal };
  let open = true;
  const close = async (used: number) => {
    if (!open) return;
    open = false;
    await registry.settleUsage({ keySha256, kind: budget.kind, day: hold.day, reserved: hold.amount, used });
  };
  return {
    ok: true,
    reservation: {
      settle: (used) => close(used > 0 ? used : hold.amount),
      refund: () => close(0),
    },
  };
}
