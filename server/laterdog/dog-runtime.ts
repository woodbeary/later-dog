import {
  COMPUTER_ID,
  ComputersApiError,
  type BoxDogPlacement,
  type BoxPlacements,
  type ComputersClient,
} from "./cloud-computers.ts";

export const HEAVY_DOG_PROMOTE_BYTES = 1536 * 1024 * 1024;
export const DEFAULT_PLACEMENT_CACHE_TTL_MS = 30_000;
export const DEFAULT_PLACEMENT_ERROR_BACKOFF_MS = 60_000;
export const TIER0_POOL_ENV = "LATERDOG_TIER0_POOL";

export type ExecutionTier = "pool" | "shared" | "dedicated";

export type TierReason =
  | "placement_dedicated"
  | "heavy_disk"
  | "repository"
  | "dedicated_requested"
  | "pool_fast_path"
  | "screen_on_box"
  | "browser_required"
  | "shell_required"
  | "file_state_required"
  | "work_folder_required"
  | "shared_box_default";

export type EscalationTrigger =
  | { kind: "browser" }
  | { kind: "shell" }
  | { kind: "file_state" }
  | { kind: "work_folder" }
  | { kind: "disk_bytes"; bytes: number }
  | { kind: "repository"; repository: string }
  | { kind: "heavy_build" };

export interface TierEscalation {
  from: ExecutionTier;
  to: ExecutionTier;
  trigger: EscalationTrigger["kind"];
  reason: string;
}

export interface ChooseExecutionTierInput {
  dog: string;
  placement?: BoxDogPlacement | null;
  savedBytes?: number;
  dedicatedRequested?: boolean;
  hasRepository?: boolean;
  hasWorkFolder?: boolean;
  hasActiveBoxScreen?: boolean;
  workOnSharedBox?: boolean;
  needsBrowser?: boolean;
  needsShell?: boolean;
  needsFileState?: boolean;
  statelessTurn?: boolean;
  poolFastPathEnabled?: boolean;
  heavyPromoteBytes?: number;
}

export interface ExecutionTierDecision {
  tier: ExecutionTier;
  reason: TierReason;
  computerId?: string;
  shard?: number;
  shouldPromote?: boolean;
}

export function poolFastPathEnabled(env: NodeJS.ProcessEnv = process.env, override?: boolean): boolean {
  if (override !== undefined) return override;
  const raw = env[TIER0_POOL_ENV]?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

export function chooseExecutionTier(input: ChooseExecutionTierInput): ExecutionTierDecision {
  const placement = input.placement ?? undefined;
  const validComputerId = placement?.computerId && COMPUTER_ID.test(placement.computerId) ? placement.computerId : undefined;
  const threshold = input.heavyPromoteBytes ?? HEAVY_DOG_PROMOTE_BYTES;

  if (placement?.tier === "dedicated" && validComputerId) {
    return { tier: "dedicated", reason: "placement_dedicated", computerId: validComputerId };
  }

  const diskBytes = Math.max(
    typeof input.savedBytes === "number" && Number.isFinite(input.savedBytes) ? input.savedBytes : 0,
    typeof placement?.diskBytes === "number" && Number.isFinite(placement.diskBytes) ? placement.diskBytes : 0,
  );
  if (diskBytes >= threshold) {
    return {
      tier: "dedicated",
      reason: "heavy_disk",
      ...(validComputerId ? { computerId: validComputerId } : {}),
      shouldPromote: placement?.tier !== "dedicated" || !validComputerId,
    };
  }

  if (input.dedicatedRequested) {
    return {
      tier: "dedicated",
      reason: "dedicated_requested",
      ...(validComputerId ? { computerId: validComputerId } : {}),
    };
  }

  if (input.hasRepository) {
    return {
      tier: "dedicated",
      reason: "repository",
      ...(validComputerId ? { computerId: validComputerId } : {}),
      ...(input.workOnSharedBox && !validComputerId ? { shouldPromote: true } : {}),
    };
  }

  const poolEligible =
    input.poolFastPathEnabled === true &&
    input.statelessTurn !== false &&
    !input.hasActiveBoxScreen &&
    !input.hasWorkFolder &&
    !input.needsBrowser &&
    !input.needsShell &&
    !input.needsFileState &&
    !validComputerId;

  if (poolEligible) {
    return { tier: "pool", reason: "pool_fast_path" };
  }

  const shard = placement?.shard;
  const withShard = shard !== undefined ? { shard } : {};
  if (input.hasActiveBoxScreen) return { tier: "shared", reason: "screen_on_box", ...withShard };
  if (input.needsBrowser) return { tier: "shared", reason: "browser_required", ...withShard };
  if (input.needsShell) return { tier: "shared", reason: "shell_required", ...withShard };
  if (input.needsFileState) return { tier: "shared", reason: "file_state_required", ...withShard };
  if (input.hasWorkFolder) return { tier: "shared", reason: "work_folder_required", ...withShard };
  return { tier: "shared", reason: "shared_box_default", ...withShard };
}

export function escalateReason(
  current: ExecutionTier,
  trigger: EscalationTrigger,
  options: { heavyPromoteBytes?: number } = {},
): TierEscalation | null {
  if (current === "dedicated") return null;
  const threshold = options.heavyPromoteBytes ?? HEAVY_DOG_PROMOTE_BYTES;

  switch (trigger.kind) {
    case "browser":
      return current === "pool"
        ? { from: "pool", to: "shared", trigger: "browser", reason: "Browser interaction requires a Tier-1 shared box desktop." }
        : null;
    case "shell":
      return current === "pool"
        ? { from: "pool", to: "shared", trigger: "shell", reason: "Persistent Linux shell execution requires a Tier-1 shared box." }
        : null;
    case "file_state":
      return current === "pool"
        ? { from: "pool", to: "shared", trigger: "file_state", reason: "Persistent file state requires a Tier-1 shared box instead of ephemeral pool scratch." }
        : null;
    case "work_folder":
      return current === "pool"
        ? { from: "pool", to: "shared", trigger: "work_folder", reason: "Working folder mounts require at least a Tier-1 shared box." }
        : null;
    case "repository":
      return {
        from: current,
        to: "dedicated",
        trigger: "repository",
        reason: `Repository workload (${trigger.repository}) requires a dedicated Tier-2 computer.`,
      };
    case "heavy_build":
      return {
        from: current,
        to: "dedicated",
        trigger: "heavy_build",
        reason: "Heavy build workload requires a dedicated Tier-2 computer.",
      };
    case "disk_bytes": {
      if (!Number.isFinite(trigger.bytes) || trigger.bytes <= 0) return null;
      if (trigger.bytes >= threshold) {
        const gib = (trigger.bytes / 1024 ** 3).toFixed(2);
        return {
          from: current,
          to: "dedicated",
          trigger: "disk_bytes",
          reason: `Saved state (${gib} GiB) exceeds the dedicated-computer threshold.`,
        };
      }
      if (current === "pool") {
        return {
          from: "pool",
          to: "shared",
          trigger: "disk_bytes",
          reason: "Persistent dog storage requires a Tier-1 shared box.",
        };
      }
      return null;
    }
  }
}

export type DogPlacementClient = Pick<ComputersClient, "api" | "boxPlacements">;

export interface DogPlacementCacheOptions {
  ttlMs?: number;
  errorBackoffMs?: number;
  now?: () => number;
}

interface PlacementCacheEntry {
  data: BoxPlacements | null;
  fetchedAt: number;
  expiresAt: number;
  unsupported: boolean;
}

function isUnsupportedPlacementsError(error: unknown): boolean {
  return error instanceof ComputersApiError && (error.httpStatus === 404 || error.httpStatus === 405 || error.httpStatus === 501);
}

function raceSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason ?? Object.assign(new Error("The operation was aborted."), { name: "AbortError" }));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? Object.assign(new Error("The operation was aborted."), { name: "AbortError" }));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener("abort", onAbort); resolve(value); },
      (error) => { signal.removeEventListener("abort", onAbort); reject(error); },
    );
  });
}

export class DogPlacementCache {
  readonly #ttlMs: number;
  readonly #errorBackoffMs: number;
  readonly #now: () => number;
  readonly #entries = new Map<string, PlacementCacheEntry>();
  readonly #inflight = new Map<string, Promise<BoxPlacements | null>>();

  constructor(options: DogPlacementCacheOptions = {}) {
    this.#ttlMs = options.ttlMs ?? DEFAULT_PLACEMENT_CACHE_TTL_MS;
    this.#errorBackoffMs = options.errorBackoffMs ?? DEFAULT_PLACEMENT_ERROR_BACKOFF_MS;
    this.#now = options.now ?? Date.now;
  }

  async all(client: DogPlacementClient, options: { signal?: AbortSignal; forceRefresh?: boolean } = {}): Promise<BoxPlacements | null> {
    options.signal?.throwIfAborted();
    const api = client.api;
    const now = this.#now();
    const cached = this.#entries.get(api);
    if (!options.forceRefresh && cached && now < cached.expiresAt) return cached.data;

    let pending = this.#inflight.get(api);
    if (!pending) {
      pending = (async () => {
        try {
          const fresh = await client.boxPlacements();
          const at = this.#now();
          this.#entries.set(api, { data: fresh, fetchedAt: at, expiresAt: at + this.#ttlMs, unsupported: false });
          return fresh;
        } catch (error) {
          const at = this.#now();
          const unsupported = isUnsupportedPlacementsError(error);
          const fallback = unsupported ? null : (this.#entries.get(api)?.data ?? null);
          this.#entries.set(api, { data: fallback, fetchedAt: at, expiresAt: at + this.#errorBackoffMs, unsupported });
          return fallback;
        } finally {
          if (this.#inflight.get(api) === pending) this.#inflight.delete(api);
        }
      })();
      this.#inflight.set(api, pending);
    }

    return raceSignal(pending, options.signal);
  }

  async get(client: DogPlacementClient, dog: string, options: { signal?: AbortSignal; forceRefresh?: boolean } = {}): Promise<BoxDogPlacement | null> {
    const all = await this.all(client, options);
    if (!all) return null;
    const explicit = all.placements[dog];
    if (explicit) return explicit;
    const shard = all.dogs[dog];
    if (shard !== undefined) return { dog, tier: "shared", shard };
    return null;
  }

  notePlacement(api: string, placement: BoxDogPlacement): void {
    const now = this.#now();
    const existing = this.#entries.get(api);
    const base: BoxPlacements = existing?.data ?? { dogs: {}, placements: {}, promotionCandidates: [] };
    const next: BoxPlacements = {
      ...base,
      placements: { ...base.placements, [placement.dog]: placement },
      dogs: placement.shard !== undefined ? { ...base.dogs, [placement.dog]: placement.shard } : base.dogs,
    };
    this.#entries.set(api, { data: next, fetchedAt: now, expiresAt: now + this.#ttlMs, unsupported: false });
  }

  isUnread(api: string): boolean {
    const entry = this.#entries.get(api);
    return Boolean(entry && !entry.data && !entry.unsupported);
  }

  isUnsupported(api: string): boolean {
    const entry = this.#entries.get(api);
    return Boolean(entry && entry.unsupported && this.#now() < entry.expiresAt);
  }

  invalidate(api?: string): void {
    if (api === undefined) this.#entries.clear();
    else this.#entries.delete(api);
  }
}

export const dogPlacementCache = new DogPlacementCache();

export function resetDogPlacementCache(): void {
  dogPlacementCache.invalidate();
}

export interface ResolveDogExecutionInput {
  dog: string;
  client?: DogPlacementClient | null;
  cache?: DogPlacementCache;
  workOnSharedBox: boolean;
  hasActiveBoxScreen?: boolean;
  dedicatedRequested?: boolean;
  hasRepository?: boolean;
  hasWorkFolder?: boolean;
  needsBrowser?: boolean;
  needsShell?: boolean;
  needsFileState?: boolean;
  statelessTurn?: boolean;
  poolFastPathEnabled?: boolean;
  savedBytes?: number;
  heavyPromoteBytes?: number;
  signal?: AbortSignal;
}

export interface DogExecutionResolution {
  decision: ExecutionTierDecision;
  placement: BoxDogPlacement | null;
  target: ExecutionTier;
  dedicatedComputerId?: string;
  promotionNeeded: boolean;
}

export async function resolveDogExecution(input: ResolveDogExecutionInput): Promise<DogExecutionResolution> {
  const cache = input.cache ?? dogPlacementCache;
  let placement: BoxDogPlacement | null = null;
  if (input.client && (input.workOnSharedBox || input.poolFastPathEnabled)) {
    placement = await cache.get(input.client, input.dog, { signal: input.signal });
  }

  const maybePool =
    input.poolFastPathEnabled === true &&
    input.statelessTurn !== false &&
    !input.hasActiveBoxScreen &&
    !input.hasWorkFolder &&
    !input.hasRepository &&
    !input.needsBrowser &&
    !input.needsShell &&
    !input.needsFileState;

  const decision = chooseExecutionTier({
    dog: input.dog,
    placement,
    savedBytes: input.savedBytes,
    dedicatedRequested: input.dedicatedRequested ?? (!input.workOnSharedBox && !maybePool),
    hasRepository: input.hasRepository,
    hasWorkFolder: input.hasWorkFolder,
    hasActiveBoxScreen: input.hasActiveBoxScreen,
    workOnSharedBox: input.workOnSharedBox,
    needsBrowser: input.needsBrowser,
    needsShell: input.needsShell,
    needsFileState: input.needsFileState,
    statelessTurn: input.statelessTurn,
    poolFastPathEnabled: input.poolFastPathEnabled,
    heavyPromoteBytes: input.heavyPromoteBytes,
  });

  if (decision.tier === "dedicated") {
    if (decision.computerId) {
      return {
        decision,
        placement,
        target: "dedicated",
        dedicatedComputerId: decision.computerId,
        promotionNeeded: false,
      };
    }
    if (input.workOnSharedBox) {
      return {
        decision,
        placement,
        target: "shared",
        promotionNeeded: Boolean(decision.shouldPromote),
      };
    }
    return {
      decision,
      placement,
      target: "dedicated",
      promotionNeeded: false,
    };
  }

  return {
    decision,
    placement,
    target: decision.tier,
    promotionNeeded: false,
  };
}
