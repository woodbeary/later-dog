import type { Refusal } from "./auth";
import { changesBeside, changesOver, changesUnder, type ChangesCopy } from "./box-changes";
import { HEAVY_DOG_PROMOTE_BYTES } from "./box-keeping";
import type { Placement } from "./box-routes";

const SHA256 = /^[0-9a-f]{64}$/;
const MOVE_REASONS = ["disk_threshold", "repository", "manual"] as const;

export type DogPlacementTier = "shared" | "dedicated";
export type PromotedReason = (typeof MOVE_REASONS)[number];

export interface DogPlacementMigration {
  to: DogPlacementTier;
  leaseId: string;
  startedAt: number;
  shard?: number;
}

export type BoxSpot = "own" | number;

export interface DogPlacementRecord {
  dog: string;
  tier: DogPlacementTier;
  shard?: number;
  computerId?: string;
  diskBytes?: number;
  unpackedBytes?: number;
  promotedReason?: PromotedReason;
  migrating?: DogPlacementMigration;
  leftover?: BoxSpot;
  updatedAt: number;
}

export type DogPlacementMap = Record<string, DogPlacementRecord>;

export type Holder =
  | { at: "own" }
  | { at: "shared"; shard: number }
  | { at: "moving"; leaseId: string }
  | { at: "nowhere" };

export function holderOf(record: DogPlacementRecord | undefined, shard: number): Holder {
  if (record?.computerId) return { at: "nowhere" };
  if (record?.migrating) return { at: "moving", leaseId: record.migrating.leaseId };
  return record?.tier === "dedicated" ? { at: "own" } : { at: "shared", shard };
}

export function startDogMove(record: DogPlacementRecord | undefined, dog: string, move: DogPlacementMigration): DogPlacementRecord {
  return { ...(record ?? { dog, tier: "shared" }), migrating: move, updatedAt: move.startedAt };
}

export function dropDogMove(record: DogPlacementRecord, now: number, reached = true): DogPlacementRecord {
  const { migrating, ...kept } = record;
  const target = migrating?.to === "dedicated" ? "own" : migrating?.shard;
  return { ...kept, ...(reached && target !== undefined ? { leftover: target } : {}), updatedAt: now };
}

export interface DogMoveFacts {
  to: DogPlacementTier;
  left: BoxSpot;
  shard?: number;
  diskBytes?: number;
  unpackedBytes?: number;
  reason?: PromotedReason;
}

export function finishDogMove(record: DogPlacementRecord, facts: DogMoveFacts, now: number): DogPlacementRecord {
  const shard = facts.shard ?? record.shard;
  return {
    dog: record.dog,
    tier: facts.to,
    ...(shard !== undefined ? { shard } : {}),
    ...(facts.diskBytes !== undefined ? { diskBytes: facts.diskBytes } : {}),
    ...(facts.unpackedBytes !== undefined ? { unpackedBytes: facts.unpackedBytes } : {}),
    ...(facts.to === "dedicated" ? { promotedReason: facts.reason ?? "manual" } : {}),
    leftover: facts.left,
    updatedAt: now,
  };
}

export interface CopyPin { sha256: string; changes?: string }

export const samePin = (one: CopyPin | undefined, other: CopyPin | undefined): boolean =>
  one !== undefined && other !== undefined && one.sha256 === other.sha256 && one.changes === other.changes;

export interface MoveRefusal { ok: false; status: number; code: string; message: string }

export type MoveStep<T = object> = ({ ok: true } & T) | MoveRefusal;

export const moveRefusal = (status: number, code: string, message: string): MoveRefusal => ({ ok: false, status, code, message });

export const DOG_MOVING = moveRefusal(409, "dog_moving", "This dog is moving to another computer; try again in a few minutes.");
export const DOG_ELSEWHERE = moveRefusal(409, "dog_moved", "This dog's computer has moved; try again.");
export const HOLDER_UNKNOWN = moveRefusal(503, "box_starting", "The computer could not confirm that it holds this dog; try again in a few seconds.");
export const MOVE_RUNNING = moveRefusal(409, "move_in_progress", "This dog is already being moved.");
export const MOVE_LOST = moveRefusal(409, "move_lost", "This move is no longer in charge of the dog, so it did nothing.");
export const DOGS_UNLISTED = moveRefusal(503, "box_unresponsive", "The computer is running but did not say which dogs are on it.");
export const COPY_CHANGED = moveRefusal(409, "copy_changed", "The stored copy changed while the dog was moving.");
export const NO_ROOM_THERE = moveRefusal(409, "no_room", "The computer it would move to does not have the room for this dog.");
export const OWN_COMPUTER = moveRefusal(409, "own_computer", "This dog has its own computer.");

export const stillWorking = (why: string): MoveRefusal =>
  moveRefusal(409, "dog_working", `The dog is still working: ${why}. Move it when it is idle, or send "stop": true to end its programs.`);

export function leftBehind(found: ReadonlyArray<{ path: string }>, count: number): MoveRefusal {
  const named = found.slice(0, 10).map((item) => item.path).join(", ");
  const more = count > 10 ? ` and ${count - 10} more` : "";
  return moveRefusal(409, "dog_leftovers", `Files outside the dog's saved home would be lost: ${named}${more}. Move them into the home or delete them, then try again.`);
}

export interface StoredProfileSummary {
  dog: string;
  bytes: number;
  sha256: string;
  savedAt: string;
  changesBytes?: number;
}

export interface PromotionCandidate {
  dog: string;
  shard: number;
  bytes: number;
  savedAt: string;
}

export interface BoxPlacementsView {
  dogs: Record<string, number>;
  shards: Array<{ shard: number; dogs: number; bytes: number }>;
  placements: DogPlacementMap;
  heavyThresholdBytes: number;
  promotionCandidates: PromotionCandidate[];
}

const NAMED_PERSON = /^(registry|trial:[A-Za-z0-9_-]{1,64})$/;

export function parseMoveBody(raw: unknown): { ok: true; value: { person: string; stop: boolean; reason: PromotedReason } } | { ok: false; refusal: Refusal } {
  const invalid = (code: string, message: string) => ({ ok: false as const, refusal: { status: 400, code, message } });
  if (raw !== undefined && raw !== null && (typeof raw !== "object" || Array.isArray(raw))) return invalid("invalid_body", "The body must be a JSON object.");
  const { person, stop = false, reason = "manual" } = (raw ?? {}) as { person?: unknown; stop?: unknown; reason?: unknown };
  if (typeof person !== "string" || !NAMED_PERSON.test(person)) return invalid("person_required", "Name whose dog it is: person is \"registry\" or \"trial:<id>\".");
  if (typeof stop !== "boolean") return invalid("invalid_stop", "stop must be true or false.");
  if (typeof reason !== "string" || !(MOVE_REASONS as readonly string[]).includes(reason)) return invalid("invalid_reason", `reason must be one of ${MOVE_REASONS.join(", ")}.`);
  return { ok: true, value: { person, stop, reason: reason as PromotedReason } };
}

export async function savedProfilesFromBucket(bucket: R2Bucket, person: string): Promise<StoredProfileSummary[]> {
  const prefix = `box/${person}/profiles/`;
  const listed = await bucket.list({ prefix, include: ["customMetadata"] });
  const changes = await changesUnder(bucket, prefix).catch(() => new Map<string, ChangesCopy>());
  return listed.objects
    .filter((object) => object.key.endsWith(".tgz"))
    .map((object) => {
      const sha256 = object.customMetadata?.sha256 ?? "";
      const more = SHA256.test(sha256) ? changes.get(changesBeside(object.key, sha256)) : undefined;
      return {
        dog: object.key.split("/").pop()!.replace(/\.tgz$/, ""),
        bytes: object.size,
        sha256,
        savedAt: more?.savedAt ?? object.customMetadata?.savedAt ?? object.uploaded.toISOString(),
        ...(more ? { changesBytes: more.bytes } : {}),
      };
    });
}

export function buildPlacementsView(input: {
  placement: Placement;
  records: DogPlacementMap;
  saved: StoredProfileSummary[];
  heavyThresholdBytes?: number;
}): BoxPlacementsView {
  const threshold = input.heavyThresholdBytes ?? HEAVY_DOG_PROMOTE_BYTES;
  const savedByDog = new Map<string, StoredProfileSummary>();
  for (const item of input.saved) savedByDog.set(item.dog, item);
  const allDogs = new Set<string>([
    ...Object.keys(input.placement.dogs),
    ...Object.keys(input.records),
    ...savedByDog.keys(),
  ]);
  const placements: DogPlacementMap = {};
  const shardTotals = new Map<number, { dogs: number; bytes: number }>([[0, { dogs: 0, bytes: 0 }]]);
  for (const shard of Object.values(input.placement.dogs)) {
    if (!shardTotals.has(shard)) shardTotals.set(shard, { dogs: 0, bytes: 0 });
  }
  const promotionCandidates: PromotionCandidate[] = [];
  for (const dog of [...allDogs].sort()) {
    const stored = input.records[dog];
    const saved = savedByDog.get(dog);
    const savedBytes = saved ? saved.bytes + (saved.changesBytes ?? 0) : undefined;
    const placedShard = input.placement.dogs[dog];
    const weightBytes = input.placement.weights?.[dog];
    const effectiveBytes = savedBytes ?? stored?.diskBytes ?? weightBytes;
    const record: DogPlacementRecord = stored
      ? {
          ...stored,
          ...(stored.tier === "shared" && stored.shard === undefined && placedShard !== undefined ? { shard: placedShard } : {}),
          ...(effectiveBytes !== undefined ? { diskBytes: stored.tier === "shared" && savedBytes !== undefined ? savedBytes : (stored.diskBytes ?? effectiveBytes) } : {}),
        }
      : {
          dog,
          tier: "shared",
          ...(placedShard !== undefined ? { shard: placedShard } : {}),
          ...(effectiveBytes !== undefined ? { diskBytes: effectiveBytes } : {}),
          updatedAt: input.placement.used?.[dog] ?? (saved ? Date.parse(saved.savedAt) || 0 : 0),
        };
    placements[dog] = record;
    if (record.tier === "shared") {
      if (placedShard !== undefined) {
        const entry = shardTotals.get(placedShard) ?? { dogs: 0, bytes: 0 };
        entry.dogs += 1;
        entry.bytes += effectiveBytes ?? 0;
        shardTotals.set(placedShard, entry);
      }
      if (saved && savedBytes !== undefined && savedBytes >= threshold) {
        promotionCandidates.push({
          dog,
          shard: placedShard ?? 0,
          bytes: savedBytes,
          savedAt: saved.savedAt,
        });
      }
    }
  }
  promotionCandidates.sort((a, b) => b.bytes - a.bytes || (a.dog < b.dog ? -1 : a.dog > b.dog ? 1 : 0));
  const shards = [...shardTotals.entries()]
    .sort(([a], [b]) => a - b)
    .map(([shard, stats]) => ({ shard, dogs: stats.dogs, bytes: stats.bytes }));
  return {
    dogs: { ...input.placement.dogs },
    shards,
    placements,
    heavyThresholdBytes: threshold,
    promotionCandidates,
  };
}

export interface VerifiedProfileSource {
  key: string;
  sha256: string;
  bytes: number;
  savedAt: string;
  changes?: { key: string; sha256: string; bytes: number; savedAt: string };
}

export async function readVerifiedProfileMetadata(
  bucket: R2Bucket,
  key: string,
): Promise<{ ok: true; profile: VerifiedProfileSource } | { ok: false; status: number; code: string; message: string }> {
  const head = await bucket.head(key);
  if (!head || head.size <= 0) {
    return { ok: false, status: 404, code: "no_profile", message: "No saved R2 profile exists for this dog." };
  }
  const sha256 = head.customMetadata?.sha256 ?? "";
  if (!SHA256.test(sha256)) {
    return { ok: false, status: 422, code: "invalid_checksum", message: "The saved R2 profile has no valid SHA-256 checksum." };
  }
  const savedAt = head.customMetadata?.savedAt ?? head.uploaded.toISOString();
  const changes = await changesOver(bucket, key, sha256);
  return {
    ok: true,
    profile: {
      key,
      sha256,
      bytes: head.size + (changes?.bytes ?? 0),
      savedAt: changes?.savedAt ?? savedAt,
      ...(changes ? { changes: { key: changes.key, sha256: changes.sha256, bytes: changes.bytes, savedAt: changes.savedAt } } : {}),
    },
  };
}


export interface Departed { present: boolean; copy: CopyPin; bytes: number; unpackedBytes?: number }

export interface MovePorts {
  readiness(from: BoxSpot): Promise<MoveStep<{ bytes?: number }>>;
  prepare(to: BoxSpot, need: number | undefined): Promise<MoveStep>;
  spare(full: BoxSpot): BoxSpot | undefined;
  depart(from: BoxSpot): Promise<MoveStep<Departed>>;
  arrive(to: BoxSpot, copy: CopyPin): Promise<MoveStep<{ generation: number; unpackedBytes?: number }>>;
  recheck(from: BoxSpot, present: boolean): Promise<MoveStep>;
  holds(to: BoxSpot, generation: number): Promise<MoveStep>;
  stored(): Promise<CopyPin | undefined>;
  commit(to: BoxSpot, departed: Departed): boolean;
  abandon(reached: boolean): void;
  drop(spot: BoxSpot): Promise<MoveStep>;
}

export async function moveDog(ports: MovePorts, from: BoxSpot, to: BoxSpot): Promise<MoveStep<{ to: BoxSpot; bytes: number; cleaned: boolean }>> {
  const failed = (error: unknown) => moveRefusal(500, "move_failed", error instanceof Error ? error.message : String(error));
  const dropped = (spot: BoxSpot) => ports.drop(spot).then((step) => step.ok, () => false);
  let target = to;
  let reached = false;
  const run = async (): Promise<MoveStep<{ bytes: number }>> => {
    const ready = await ports.readiness(from);
    if (!ready.ok) return ready;
    reached = true;
    let there = await ports.prepare(target, ready.bytes);
    const spare = !there.ok && there.code === NO_ROOM_THERE.code ? ports.spare(target) : undefined;
    if (spare !== undefined) {
      await dropped(target);
      target = spare;
      there = await ports.prepare(target, ready.bytes);
    }
    if (!there.ok) return there;
    const departed = await ports.depart(from);
    if (!departed.ok) return departed;
    const arrived = await ports.arrive(target, departed.copy);
    if (!arrived.ok) return arrived;
    const quiet = await ports.recheck(from, departed.present);
    if (!quiet.ok) return quiet;
    const kept = await ports.holds(target, arrived.generation);
    if (!kept.ok) return kept;
    if (!samePin(await ports.stored(), departed.copy)) return COPY_CHANGED;
    const unpackedBytes = arrived.unpackedBytes ?? departed.unpackedBytes;
    return ports.commit(target, { ...departed, ...(unpackedBytes === undefined ? {} : { unpackedBytes }) }) ? { ok: true, bytes: departed.bytes } : MOVE_LOST;
  };
  const moved = await run().catch(failed);
  if (!moved.ok) {
    try { ports.abandon(reached); } catch (error) { console.error(`laterdog computers: [box] could not clear a move's mark: ${failed(error).message}`); }
    if (reached) await dropped(target);
    return moved;
  }
  return { ok: true, to: target, bytes: moved.bytes, cleaned: await dropped(from) };
}
