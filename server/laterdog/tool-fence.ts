export const FENCE_HOLD_MS = 2_500;

export const FILES_STILL_SAVING =
  "Not run yet: later.dog is still saving a copy of this dog's files from before this turn, so nothing may read or change them for a moment. Wait a few seconds, then call this tool again.";

type Fence = { generation: string; ready: Promise<void>; settled: boolean; open: boolean };

export interface ToolFences {
  raise(threadId: string, generation: string, landed: Promise<unknown>): void;
  hold(threadId: string, waitMs?: number): Promise<boolean>;
  accepts(threadId: string, generation: string): boolean;
  close(threadId: string, generation?: string): void;
  pending(threadId: string): boolean;
}

export function createToolFences(): ToolFences {
  const fences = new Map<string, Fence>();
  return {
    raise(threadId, generation, landed) {
      const fence: Fence = { generation, ready: Promise.resolve(), settled: false, open: true };
      fence.ready = landed.then(() => undefined, () => undefined).finally(() => {
        fence.settled = true;
        if (fences.get(threadId) === fence && !fence.open) fences.delete(threadId);
      });
      fences.set(threadId, fence);
    },
    async hold(threadId, waitMs = FENCE_HOLD_MS) {
      const fence = fences.get(threadId);
      if (!fence || fence.settled) return true;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), waitMs); });
      try {
        return await Promise.race([fence.ready.then(() => true as const), late]);
      } finally {
        clearTimeout(timer);
      }
    },
    accepts(threadId, generation) {
      const fence = fences.get(threadId);
      return fence?.generation === generation && fence.open;
    },
    close(threadId, generation) {
      const fence = fences.get(threadId);
      if (!fence || (generation !== undefined && fence.generation !== generation)) return;
      fence.open = false;
      if (fence.settled) fences.delete(threadId);
    },
    pending(threadId) {
      const fence = fences.get(threadId);
      return Boolean(fence && !fence.settled);
    },
  };
}
