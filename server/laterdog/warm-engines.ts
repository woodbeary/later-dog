import { writeFile } from "node:fs/promises";
import { sessionIdlePolicy } from "../drivers/session-idle.ts";
import { CGROUP_MEMORY_CURRENT, CGROUP_MEMORY_MAX, cgroupBytes, readSystemFile } from "./home-health-log.ts";

export interface MemoryGauge {
  availableBytes(): number;
}

export type EnginePriority = (pid: number, resting: boolean) => void;

export interface RestingEngine {
  pid: number | undefined;
  onHome: boolean;
  idleMs: number | null;
  close: (why: string) => void;
}

export interface OwnedEngine {
  adapter: object;
  idle(): boolean;
  drain(): Promise<void>;
  abandon?(): void;
}

export const ABANDON_AFTER_FAILED_STOPS = 2;

export interface WarmEngines {
  vacated(key: string, waitMs: number): Promise<void>;
  own(key: string, engine: object, owned: OwnedEngine): void;
  release(key: string, engine: object): void;
  retire(key: string, engine: object): Promise<void>;
  launch<T>(key: string, adapter: object, signal: AbortSignal, run: (check: () => void) => Promise<T>): Promise<T>;
  rest(engine: object, resting: RestingEngine): void;
  wake(engine: object): void;
  forget(engine: object): void;
  makeRoom(bytes?: number): void;
}

export const ENGINE_BYTES = 256 * 1024 ** 2;
export const RESERVE_BYTES = 1024 ** 3;
const CHECK_EVERY_MS = 5_000;

export const CGROUP_MEMORY_STAT = "/sys/fs/cgroup/memory.stat";

export function containerAvailableBytes(read: (path: string) => string | null = readSystemFile): number | null {
  const limit = cgroupBytes(read(CGROUP_MEMORY_MAX));
  const current = cgroupBytes(read(CGROUP_MEMORY_CURRENT));
  if (limit === null || current === null) return null;
  const droppable = Number(/^inactive_file (\d+)$/m.exec(read(CGROUP_MEMORY_STAT) ?? "")?.[1] ?? 0);
  return Math.max(0, limit - Math.max(0, current - droppable));
}

export const linuxMemory: MemoryGauge | null = process.platform === "linux"
  ? { availableBytes: () => containerAvailableBytes() ?? process.availableMemory() }
  : null;

export const closeRestingFirstOnLinux: EnginePriority = (pid, resting) => {
  if (process.platform !== "linux") return;
  void writeFile(`/proc/${pid}/oom_score_adj`, resting ? "1000" : "0").catch(() => {});
};

export function engineIdleLimit(
  driverPrefix: string,
  env: Record<string, string | undefined> = process.env,
  memory: MemoryGauge | null = linuxMemory,
): number | null {
  const configured = env[`LATERDOG_${driverPrefix}_SESSION_IDLE_MS`] ?? env.LATERDOG_SESSION_IDLE_MS;
  return configured === undefined && memory ? null : sessionIdlePolicy(driverPrefix, env).idleMs;
}

export function createWarmEngines({
  memory,
  priority = () => {},
  now = Date.now,
  checkEveryMs = CHECK_EVERY_MS,
}: {
  memory: MemoryGauge | null;
  priority?: EnginePriority;
  now?: () => number;
  checkEveryMs?: number;
}): WarmEngines {
  const owners = new Map<string, OwnedEngine & { engine: object; draining?: Promise<void>; failedStops: number }>();
  const leaving = new Map<string, Set<() => void>>();
  const launches = new Map<string, object>();
  const resting = new Map<object, RestingEngine & { since: number; timer: ReturnType<typeof setTimeout> | null }>();
  let watch: ReturnType<typeof setInterval> | null = null;

  const take = (engine: object) => {
    const held = resting.get(engine);
    if (!held) return undefined;
    resting.delete(engine);
    if (held.timer) clearTimeout(held.timer);
    if (!resting.size && watch) {
      clearInterval(watch);
      watch = null;
    }
    return held;
  };

  const makeRoom = (bytes = 0) => {
    if (!memory || !resting.size) return;
    let short = RESERVE_BYTES + bytes - memory.availableBytes();
    const longestResting = [...resting.entries()].filter(([, held]) => held.onHome).sort(([, a], [, b]) => a.since - b.since);
    for (const [engine] of longestResting) {
      if (short <= 0) return;
      take(engine)?.close("low memory");
      short -= ENGINE_BYTES;
    }
  };

  const release = (key: string, engine: object) => {
    if (owners.get(key)?.engine !== engine) return;
    owners.delete(key);
    for (const done of leaving.get(key) ?? []) done();
    leaving.delete(key);
  };

  const retire = (key: string, engine: object): Promise<void> => {
    const held = owners.get(key);
    if (!held || held.engine !== engine) return Promise.reject(new Error("The engine owner changed."));
    if (!held.draining) {
      if (!held.idle()) return Promise.reject(new Error("This chat's engine is still working."));
      const draining: Promise<void> = held.drain().then(() => {
        if (owners.get(key) === held) throw new Error("The previous engine stop was not confirmed.");
      }).catch((error: unknown) => {
        if (owners.get(key) !== held) return;
        held.failedStops += 1;
        if (!held.abandon || held.failedStops < ABANDON_AFTER_FAILED_STOPS) throw error;
        held.abandon();
        release(key, held.engine);
      }).finally(() => {
        if (held.draining === draining) held.draining = undefined;
      });
      held.draining = draining;
    }
    return held.draining;
  };

  return {
    async vacated(key, waitMs) {
      if (!owners.has(key)) return;
      const freed = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => { leaving.get(key)?.delete(done); resolve(false); }, waitMs);
        const done = () => { clearTimeout(timer); resolve(true); };
        leaving.set(key, (leaving.get(key) ?? new Set()).add(done));
      });
      if (!freed && owners.has(key)) throw new Error("The previous engine stop was not confirmed.");
    },
    retire,
    own(key, engine, owned) {
      if (owners.has(key)) throw new Error("This chat still has an engine owner.");
      owners.set(key, { ...owned, engine, failedStops: 0 });
    },
    release,
    async launch(key, adapter, signal, run) {
      const request = {};
      const held = owners.get(key);
      if (held && held.adapter !== adapter && !held.draining && !held.idle()) throw new Error("This chat's engine is still working.");
      launches.set(key, request);
      const check = () => {
        if (signal.aborted || launches.get(key) !== request) throw new Error("This engine start was interrupted or replaced by a newer message.");
      };
      try {
        check();
        if (held && (held.adapter !== adapter || held.draining)) {
          await retire(key, held.engine);
          check();
        }
        check();
        return await run(check);
      } finally {
        if (launches.get(key) === request) launches.delete(key);
      }
    },
    rest(engine, { pid, onHome, idleMs, close }) {
      take(engine);
      const timer = idleMs === null ? null : setTimeout(() => take(engine)?.close("idle"), idleMs);
      timer?.unref?.();
      resting.set(engine, { pid, onHome, idleMs, close, since: now(), timer });
      if (pid) priority(pid, true);
      if (memory && !watch) {
        watch = setInterval(() => makeRoom(), checkEveryMs);
        watch.unref?.();
      }
      makeRoom();
    },
    wake(engine) {
      const held = take(engine);
      if (held?.pid) priority(held.pid, false);
    },
    forget(engine) {
      take(engine);
    },
    makeRoom,
  };
}

export const warmEngines = createWarmEngines({ memory: linuxMemory, priority: closeRestingFirstOnLinux });
