import { FULL_MIN_BYTES, levelRank, spaceLevel, spaceLine, type HomeSpace, type SpaceLevel } from "./disk-budget.ts";

export const SPACE_SAMPLE_MS = 2_000;
export const SAFETY_PASS_MS = 60 * 60_000;
export const UPKEEP_SETTLE_MS = 1_000;
export const QUIET_PASS_GAP_MS = 60_000;
export const LEVEL_HOLD_SHARE = 0.25;

export type UpkeepReason = "bytes" | "tight" | "full" | "turn" | "hourly" | "asked";

const REASON_ORDER: readonly UpkeepReason[] = ["asked", "full", "tight", "bytes", "turn", "hourly"];
const QUIET_REASONS: ReadonlySet<UpkeepReason> = new Set(["turn", "hourly"]);

export function strongestReason(reasons: Iterable<UpkeepReason>): UpkeepReason | null {
  const asked = new Set(reasons);
  return REASON_ORDER.find((reason) => asked.has(reason)) ?? null;
}

export interface SpaceWatchDeps {
  read(): HomeSpace | null;
  upkeep(reason: UpkeepReason, threadIds: readonly string[]): Promise<unknown>;
  onLevel?(space: HomeSpace, previous: SpaceLevel | null): void;
  log?(line: string): void;
  now?(): number;
  sampleMs?: number;
  safetyMs?: number;
  settleMs?: number;
  quietGapMs?: number;
}

export interface SpaceWatch {
  sample(): HomeSpace | null;
  turnEnded(threadId: string): void;
  request(reason: UpkeepReason): Promise<void>;
  last(): HomeSpace | null;
  consumedBytes(): number;
  idle(): Promise<void>;
  stop(): void;
}

export function consumedSince(mostFree: number, space: HomeSpace): number {
  return Math.max(0, mostFree - (space.freeBytes + space.saveCopyBytes));
}

export function levelHoldBytes(space: HomeSpace): number {
  return Math.max(FULL_MIN_BYTES, Math.floor(LEVEL_HOLD_SHARE * space.triggerBytes));
}

export function heldLevel(space: HomeSpace, held: SpaceLevel | null): SpaceLevel {
  if (held === null || levelRank(space.level) >= levelRank(held)) return space.level;
  const clear = spaceLevel(space.allowanceLeft - levelHoldBytes(space), space.workBytes);
  return levelRank(clear) < levelRank(held) ? clear : held;
}

export function startSpaceWatch(deps: SpaceWatchDeps): SpaceWatch {
  const log = deps.log ?? ((line: string) => console.log(line));
  const now = deps.now ?? Date.now;
  const settleMs = deps.settleMs ?? UPKEEP_SETTLE_MS;
  const quietGapMs = deps.quietGapMs ?? QUIET_PASS_GAP_MS;
  let last: HomeSpace | null = null;
  let level: SpaceLevel | null = null;
  let mostFree: number | null = null;
  let consumed = 0;
  const reasons = new Set<UpkeepReason>();
  const threads = new Set<string>();
  let waiters: Array<() => void> = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  let timerDue = Number.POSITIVE_INFINITY;
  let running: Promise<void> | null = null;
  let lastPassAt = Number.NEGATIVE_INFINITY;
  let stopped = false;

  const release = (done: Array<() => void>) => { for (const resolve of done) resolve(); };

  const pass = async (): Promise<void> => {
    const reason = strongestReason(reasons);
    const chats = [...threads];
    const done = waiters;
    reasons.clear();
    threads.clear();
    waiters = [];
    if (!reason) return release(done);
    lastPassAt = now();
    mostFree = last ? last.freeBytes : null;
    consumed = 0;
    try {
      await deps.upkeep(reason, chats);
    } catch (error) {
      log(`laterdog home: upkeep pass failed: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      release(done);
    }
  };

  const dueFor = (reason: UpkeepReason) => (QUIET_REASONS.has(reason) ? Math.max(now() + settleMs, lastPassAt + quietGapMs) : now() + settleMs);

  const drain = () => {
    timer = null;
    timerDue = Number.POSITIVE_INFINITY;
    if (running || stopped) return;
    running = pass().finally(() => {
      running = null;
      schedule();
    });
  };

  function schedule(): void {
    if (running || stopped || !reasons.size) return;
    const due = Math.min(...[...reasons].map(dueFor));
    if (timer && timerDue <= due) return;
    if (timer) clearTimeout(timer);
    timerDue = due;
    timer = setTimeout(drain, Math.max(0, due - now()));
    timer.unref?.();
  }

  const request = (reason: UpkeepReason): Promise<void> => {
    if (stopped) return Promise.resolve();
    reasons.add(reason);
    const settled = new Promise<void>((resolve) => { waiters.push(resolve); });
    schedule();
    return settled;
  };

  const sample = (): HomeSpace | null => {
    const space = deps.read();
    if (!space) return null;
    last = space;
    mostFree = Math.max(mostFree ?? space.freeBytes, space.freeBytes);
    consumed = consumedSince(mostFree, space);
    const next = heldLevel(space, level);
    if (level !== next) {
      const previous = level;
      level = next;
      const seen = next === space.level ? space : { ...space, level: next };
      log(spaceLine(seen));
      deps.onLevel?.(seen, previous);
      if (next !== "room" && (previous === null || levelRank(next) > levelRank(previous))) void request(next);
    }
    if (consumed >= space.triggerBytes && space.triggerBytes > 0) void request("bytes");
    return space;
  };

  const sampler = setInterval(sample, deps.sampleMs ?? SPACE_SAMPLE_MS);
  sampler.unref?.();
  const safety = setInterval(() => { void request("hourly"); }, deps.safetyMs ?? SAFETY_PASS_MS);
  safety.unref?.();
  sample();

  return {
    sample,
    turnEnded(threadId) {
      threads.add(threadId);
      void request("turn");
    },
    request,
    last: () => last,
    consumedBytes: () => consumed,
    async idle() {
      while (timer || running) {
        if (timer) {
          clearTimeout(timer);
          drain();
        }
        await running;
      }
    },
    stop() {
      stopped = true;
      clearInterval(sampler);
      clearInterval(safety);
      if (timer) clearTimeout(timer);
      timer = null;
      reasons.clear();
      threads.clear();
      release(waiters);
      waiters = [];
    },
  };
}
