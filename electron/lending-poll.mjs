export const DROPPED_POLL_RETRY_MS = Object.freeze([250, 1000, 3000]);

export function droppedPollRetryMs(error, dropped, signal) {
  if (signal?.aborted || dropped >= DROPPED_POLL_RETRY_MS.length) return null;
  if (error?.home || error?.problem) return null;
  if (typeof error?.status === "number" && error.status < 500) return null;
  return DROPPED_POLL_RETRY_MS[dropped];
}

export const LEASE_BLIP_MS = 30_000;
export const RESULT_RETRY_MS = Object.freeze([1000, 3000, 10_000, 20_000]);

export function linkBlip(error) {
  if (error?.problem) return false;
  if (error?.home) return true;
  if (typeof error?.status === "number") return error.status >= 500 || error.status === 429;
  return error?.name !== "AbortError";
}

export async function deliverResult(send, signal, wait) {
  for (let attempt = 0; ; attempt++) {
    try { return await send(); } catch (error) {
      if (signal?.aborted || attempt >= RESULT_RETRY_MS.length || !linkBlip(error)) return undefined;
      try { await wait(RESULT_RETRY_MS[attempt]); } catch { return undefined; }
    }
  }
}
