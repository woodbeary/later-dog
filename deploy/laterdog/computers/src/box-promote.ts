import type { Refusal } from "./auth";
import { changesBeside, changesOver, changesUnder, type ChangesCopy } from "./box-changes";
import { HEAVY_DOG_PROMOTE_BYTES, type Rested } from "./box-keeping";
import type { Placement } from "./box-routes";
import type { ComputerView, ExecResult, Result } from "./computer";
import { SIZES, type ExecInput, type Size } from "./inputs";

export const PROMOTE_LEASE_STALE_MS = 30 * 60_000;
export const PROMOTE_CHUNK_BYTES = 8 * 1024 * 1024;
export const PROMOTE_WAKE_MS = 6 * 60_000;
export const PROMOTE_UNPACK_TIMEOUT_MS = 600_000;

const DOG_ID = /^[A-Za-z0-9_-]{1,64}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const SAFE_HOME = /^\/[A-Za-z0-9_./-]{1,200}$/;
const PROMOTE_REASONS = ["disk_threshold", "repository", "manual"] as const;

export type DogPlacementTier = "shared" | "dedicated";
export type PromotedReason = (typeof PROMOTE_REASONS)[number];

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

export function dropDogMove(record: DogPlacementRecord, now: number): DogPlacementRecord {
  const { migrating, ...kept } = record;
  const reached = migrating?.to === "dedicated" ? "own" : migrating?.shard;
  return { ...kept, ...(reached !== undefined ? { leftover: reached } : {}), updatedAt: now };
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

export function dedicatedComputerName(dog: string): string {
  if (!DOG_ID.test(dog)) throw new Error("Invalid dog id.");
  const direct = `dedicated-${dog}`;
  if (direct.length <= 64) return direct;
  let hash = 2166136261;
  for (let i = 0; i < dog.length; i += 1) {
    hash ^= dog.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return `ded-${dog.slice(0, 51)}-${hash.toString(16).padStart(8, "0")}`;
}

export function promoteIdempotencyKey(person: string, dog: string): string {
  const key = `promote:${person}:${dog}`;
  return key.length <= 200 ? key : key.slice(0, 200);
}

export function parsePromoteBody(raw: unknown): { ok: true; value: { size: Size; reason: PromotedReason } } | { ok: false; refusal: Refusal } {
  if (raw === undefined || raw === null) return { ok: true, value: { size: "standard", reason: "manual" } };
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, refusal: { status: 400, code: "invalid_body", message: "The body must be a JSON object." } };
  }
  const fields = raw as { size?: unknown; reason?: unknown };
  const size = fields.size ?? "standard";
  if (typeof size !== "string" || !Object.hasOwn(SIZES, size)) {
    return { ok: false, refusal: { status: 400, code: "invalid_size", message: `size must be one of ${Object.keys(SIZES).join(", ")}.` } };
  }
  const reason = fields.reason ?? "manual";
  if (typeof reason !== "string" || !(PROMOTE_REASONS as readonly string[]).includes(reason)) {
    return { ok: false, refusal: { status: 400, code: "invalid_reason", message: `reason must be one of ${PROMOTE_REASONS.join(", ")}.` } };
  }
  return { ok: true, value: { size: size as Size, reason: reason as PromotedReason } };
}

export type LeaseAcquireOutcome =
  | { status: "acquired"; records: DogPlacementMap; record: DogPlacementRecord; resumedFrom?: string }
  | { status: "already_dedicated"; record: DogPlacementRecord }
  | { status: "conflict"; migrating: DogPlacementMigration };

export function acquireDogPromoteLease(
  records: DogPlacementMap,
  placement: Placement,
  dog: string,
  leaseId: string,
  now: number,
  staleMs: number = PROMOTE_LEASE_STALE_MS,
): LeaseAcquireOutcome {
  const existing = records[dog];
  if (existing?.tier === "dedicated" && !existing.migrating && existing.computerId) {
    return { status: "already_dedicated", record: existing };
  }
  let resumedFrom: string | undefined;
  if (existing?.migrating) {
    if (existing.migrating.leaseId === leaseId) {
      return { status: "acquired", records, record: existing };
    }
    if (now - existing.migrating.startedAt < staleMs) {
      return { status: "conflict", migrating: existing.migrating };
    }
    resumedFrom = existing.migrating.leaseId;
  }
  const shard = existing?.shard ?? placement.dogs[dog];
  const diskBytes = existing?.diskBytes ?? placement.weights?.[dog];
  const record: DogPlacementRecord = {
    dog,
    tier: existing?.tier ?? "shared",
    ...(shard !== undefined ? { shard } : {}),
    ...(existing?.computerId ? { computerId: existing.computerId } : {}),
    ...(diskBytes !== undefined ? { diskBytes } : {}),
    ...(existing?.promotedReason ? { promotedReason: existing.promotedReason } : {}),
    migrating: { to: "dedicated", leaseId, startedAt: now },
    updatedAt: now,
  };
  return {
    status: "acquired",
    records: { ...records, [dog]: record },
    record,
    ...(resumedFrom ? { resumedFrom } : {}),
  };
}

export type CommitPlacementOutcome =
  | { ok: true; records: DogPlacementMap; record: DogPlacementRecord }
  | { ok: false; code: "lease_lost"; message: string; status: 409 };

export function commitDogPromotePlacement(
  records: DogPlacementMap,
  dog: string,
  leaseId: string,
  update: { computerId: string; promotedReason: PromotedReason; diskBytes?: number; updatedAt: number },
): CommitPlacementOutcome {
  const current = records[dog];
  if (!current?.migrating || current.migrating.leaseId !== leaseId) {
    return { ok: false, status: 409, code: "lease_lost", message: `The promotion lease for ${dog} is no longer held.` };
  }
  const diskBytes = update.diskBytes ?? current.diskBytes;
  const record: DogPlacementRecord = {
    dog,
    tier: "dedicated",
    computerId: update.computerId,
    ...(diskBytes !== undefined ? { diskBytes } : {}),
    promotedReason: update.promotedReason,
    updatedAt: update.updatedAt,
  };
  return { ok: true, records: { ...records, [dog]: record }, record };
}

export function rollbackDogPromoteLease(
  records: DogPlacementMap,
  dog: string,
  leaseId: string,
  now: number,
): { changed: boolean; records: DogPlacementMap } {
  const current = records[dog];
  if (!current?.migrating || current.migrating.leaseId !== leaseId || current.tier === "dedicated") {
    return { changed: false, records };
  }
  const next: DogPlacementRecord = {
    dog,
    tier: "shared",
    ...(current.shard !== undefined ? { shard: current.shard } : {}),
    ...(current.diskBytes !== undefined ? { diskBytes: current.diskBytes } : {}),
    updatedAt: now,
  };
  return { changed: true, records: { ...records, [dog]: next } };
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

export const promoteWorkDir = (dog: string, homeDir = "/home/dog"): string => `${homeDir}/.laterdog-promote-${dog}`;

const PYTHON_MERGE_PROMOTE = `import os, shutil, stat, sys
src_root, dst_home, work_name = sys.argv[1], sys.argv[2], sys.argv[3]
def chmod_onerror(func, path, _exc):
    try:
        os.chmod(path, 0o700)
        func(path)
    except OSError:
        pass
def rm_path(path):
    st = os.lstat(path)
    if stat.S_ISDIR(st.st_mode) and not stat.S_ISLNK(st.st_mode):
        shutil.rmtree(path, onerror=chmod_onerror)
    else:
        os.unlink(path)
def merge_move(src, dst):
    if not os.path.isdir(src) or os.path.islink(src):
        return
    os.makedirs(dst, exist_ok=True)
    for entry in os.scandir(src):
        if dst == dst_home and entry.name == work_name:
            continue
        target = os.path.join(dst, entry.name)
        st = os.lstat(entry.path)
        if stat.S_ISDIR(st.st_mode) and not stat.S_ISLNK(st.st_mode):
            if os.path.lexists(target):
                tst = os.lstat(target)
                if stat.S_ISDIR(tst.st_mode) and not stat.S_ISLNK(tst.st_mode):
                    merge_move(entry.path, target)
                    try:
                        os.rmdir(entry.path)
                    except OSError:
                        pass
                    continue
                rm_path(target)
            os.rename(entry.path, target)
        else:
            if os.path.lexists(target):
                rm_path(target)
            os.rename(entry.path, target)
merge_move(os.path.join(src_root, "home"), dst_home)
chrom_src = os.path.join(src_root, "chromium")
if os.path.isdir(chrom_src) and not os.path.islink(chrom_src):
    chrom_dst = os.path.join(dst_home, ".config", "chromium")
    os.makedirs(os.path.dirname(chrom_dst), exist_ok=True)
    if os.path.lexists(chrom_dst):
        rm_path(chrom_dst)
    os.rename(chrom_src, chrom_dst)
`;

const shellQuote = (value: string): string => `'${value.replace(/'/g, "'\\''")}'`;

export function promoteUnpackScript(
  dog: string,
  whole: { sha256: string; parts: number },
  changes?: { sha256: string; parts: number },
  homeDir = "/home/dog",
): string {
  if (!DOG_ID.test(dog)) throw new Error("Invalid dog id.");
  if (!SHA256.test(whole.sha256) || !Number.isInteger(whole.parts) || whole.parts < 1) throw new Error("Invalid whole profile metadata.");
  if (changes && (!SHA256.test(changes.sha256) || !Number.isInteger(changes.parts) || changes.parts < 1)) throw new Error("Invalid changes profile metadata.");
  if (!SAFE_HOME.test(homeDir) || homeDir === "/" || homeDir.includes("..")) throw new Error("Invalid home directory.");
  const work = promoteWorkDir(dog, homeDir);
  const workName = `.laterdog-promote-${dog}`;
  const verifyParts = (prefix: string, parts: number, expected: string): string[] => {
    const names = Array.from({ length: parts }, (_, i) => `"$work/${prefix}.part.${String(i).padStart(4, "0")}"`).join(" ");
    return [
      `for f in ${names}; do [ -f "$f" ] || { echo 'missing_part ${prefix}' >&2; exit 41; }; done`,
      `got=$(cat ${names} | $sum | awk '{print $1}')`,
      `[ "$got" = '${expected}' ] || { echo "checksum_mismatch ${prefix} got=$got expected=${expected}" >&2; exit 42; }`,
    ];
  };
  const wholeNames = Array.from({ length: whole.parts }, (_, i) => `"$work/whole.part.${String(i).padStart(4, "0")}"`).join(" ");
  const changesNames = changes ? Array.from({ length: changes.parts }, (_, i) => `"$work/changes.part.${String(i).padStart(4, "0")}"`).join(" ") : "";
  return [
    "set -euo pipefail",
    `home='${homeDir}'`,
    `work='${work}'`,
    'trap \'rm -rf "$work"\' EXIT',
    "sum=$(command -v sha256sum || echo 'shasum -a 256')",
    ...verifyParts("whole", whole.parts, whole.sha256),
    ...(changes ? verifyParts("changes", changes.parts, changes.sha256) : []),
    'rm -rf "$work/stage" && mkdir -p "$work/stage"',
    `cat ${wholeNames} | tar --no-same-owner -xzpf - -C "$work/stage"`,
    `[ -d "$work/stage/${dog}" ] || { echo 'missing_dog_dir' >&2; exit 43; }`,
    ...(changes ? [`cat ${changesNames} | tar --no-same-owner --listed-incremental=/dev/null -xzpf - -C "$work/stage"`] : []),
    `rm -f ${wholeNames}${changes ? ` ${changesNames}` : ""}`,
    `python3 -I -c ${shellQuote(PYTHON_MERGE_PROMOTE)} "$work/stage/${dog}" "$home" '${workName}'`,
    "echo ok",
  ].join("\n");
}

export interface PromotableComputer {
  describe(): Promise<Result<ComputerView>>;
  wake(input?: { fullAllowance?: boolean; patientBoot?: boolean }): Promise<Result<ComputerView>>;
  exec(input: ExecInput): Promise<Result<ExecResult>>;
  writeFile(path: string, bytes: Uint8Array): Promise<Result<{ ok: true }>>;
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

const hexOf = (buffer: ArrayBuffer): string => [...new Uint8Array(buffer)].map((byte) => byte.toString(16).padStart(2, "0")).join("");

export async function streamR2PartsToComputer(
  bucket: R2Bucket,
  key: string,
  expectedSha256: string,
  targetPrefix: string,
  writeFile: (path: string, bytes: Uint8Array) => Promise<Result<{ ok: true }>>,
  chunkBytes: number = PROMOTE_CHUNK_BYTES,
): Promise<{ ok: true; parts: number; bytes: number } | { ok: false; status: number; code: string; message: string }> {
  const object = await bucket.get(key);
  if (!object) {
    return { ok: false, status: 404, code: "no_profile", message: `Stored profile ${key} could not be read.` };
  }
  const reader = object.body.getReader();
  const hasher = new crypto.DigestStream("SHA-256");
  const hashWriter = hasher.getWriter();
  let pending = new Uint8Array(chunkBytes);
  let filled = 0;
  let parts = 0;
  let totalBytes = 0;
  const flush = async (): Promise<{ ok: true } | { ok: false; status: number; code: string; message: string }> => {
    if (filled === 0) return { ok: true };
    const path = `${targetPrefix}.part.${String(parts).padStart(4, "0")}`;
    const slice = pending.subarray(0, filled);
    const written = await writeFile(path, slice);
    if (!written.ok) return { ok: false, status: written.refusal.status, code: written.refusal.code, message: written.refusal.message };
    parts += 1;
    filled = 0;
    pending = new Uint8Array(chunkBytes);
    return { ok: true };
  };
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      await hashWriter.write(value);
      let offset = 0;
      while (offset < value.byteLength) {
        const take = Math.min(chunkBytes - filled, value.byteLength - offset);
        pending.set(value.subarray(offset, offset + take), filled);
        filled += take;
        offset += take;
        if (filled === chunkBytes) {
          const flushed = await flush();
          if (!flushed.ok) return flushed;
        }
      }
    }
    const last = await flush();
    if (!last.ok) return last;
    await hashWriter.close();
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    return { ok: false, status: 502, code: "stream_failed", message: error instanceof Error ? error.message : String(error) };
  }
  if (parts === 0 || totalBytes <= 0) {
    return { ok: false, status: 422, code: "empty_profile", message: `Stored profile ${key} is empty.` };
  }
  const actualSha256 = hexOf(await hasher.digest);
  if (actualSha256 !== expectedSha256) {
    return { ok: false, status: 502, code: "checksum_mismatch", message: `Profile ${key} SHA-256 mismatch before unpack (${actualSha256} != ${expectedSha256}).` };
  }
  return { ok: true, parts, bytes: totalBytes };
}

export async function unpackProfileToComputer(
  computer: PromotableComputer,
  bucket: R2Bucket,
  dog: string,
  profile: VerifiedProfileSource,
  options: { chunkBytes?: number; homeDir?: string } = {},
): Promise<{ ok: true } | { ok: false; status: number; code: string; message: string }> {
  const homeDir = options.homeDir ?? "/home/dog";
  const work = promoteWorkDir(dog, homeDir);
  const cleanup = () => computer.exec({ command: `rm -rf '${work}'`, timeoutMs: 60_000 }).catch(() => undefined);
  const prep = await computer.exec({ command: `rm -rf '${work}' && mkdir -p '${work}'`, timeoutMs: 60_000 });
  if (!prep.ok) return { ok: false, status: prep.refusal.status, code: prep.refusal.code, message: prep.refusal.message };
  if (prep.value.exitCode !== 0) {
    return { ok: false, status: 502, code: "stage_failed", message: `Could not prepare staging directory on dedicated computer: ${prep.value.stderr.trim() || `exit ${prep.value.exitCode}`}` };
  }
  const chunkBytes = options.chunkBytes ?? PROMOTE_CHUNK_BYTES;
  const whole = await streamR2PartsToComputer(bucket, profile.key, profile.sha256, `${work}/whole`, (path, bytes) => computer.writeFile(path, bytes), chunkBytes);
  if (!whole.ok) {
    await cleanup();
    return whole;
  }
  let changesInfo: { sha256: string; parts: number } | undefined;
  if (profile.changes) {
    const changes = await streamR2PartsToComputer(bucket, profile.changes.key, profile.changes.sha256, `${work}/changes`, (path, bytes) => computer.writeFile(path, bytes), chunkBytes);
    if (!changes.ok) {
      await cleanup();
      return changes;
    }
    changesInfo = { sha256: profile.changes.sha256, parts: changes.parts };
  }
  const script = promoteUnpackScript(dog, { sha256: profile.sha256, parts: whole.parts }, changesInfo, homeDir);
  const unpacked = await computer.exec({ command: script, timeoutMs: PROMOTE_UNPACK_TIMEOUT_MS });
  if (!unpacked.ok) {
    await cleanup();
    return { ok: false, status: unpacked.refusal.status, code: unpacked.refusal.code, message: unpacked.refusal.message };
  }
  if (unpacked.value.exitCode === 42) {
    await cleanup();
    return { ok: false, status: 502, code: "checksum_mismatch", message: unpacked.value.stderr.trim() || "Profile checksum mismatch on dedicated computer." };
  }
  if (unpacked.value.exitCode !== 0 || unpacked.value.stdout.trim().split("\n").at(-1)?.trim() !== "ok") {
    await cleanup();
    return { ok: false, status: 502, code: "unpack_failed", message: `Unpacking profile into dedicated computer failed (exit ${unpacked.value.exitCode}): ${unpacked.value.stderr.trim().slice(-300)}` };
  }
  return { ok: true };
}

export type PromoteError = { ok: false; status: number; code: string; message: string };

export interface PromotePorts {
  now(): number;
  newLeaseId(): string;
  acquireLease(dog: string, leaseId: string, now: number, staleMs: number): Promise<
    | { status: "acquired"; record: DogPlacementRecord; resumedFrom?: string }
    | { status: "already_dedicated"; record: DogPlacementRecord }
    | { status: "conflict"; migrating: DogPlacementMigration }
  >;
  ensureSaved(dog: string): Promise<{ ok: true; presentOnBox: boolean; savedAtMs?: number } | PromoteError>;
  readProfile(dog: string): Promise<{ ok: true; profile: VerifiedProfileSource } | PromoteError>;
  ensureComputer(input: { dog: string; name: string; size: Size; idempotencyKey: string; existingComputerId?: string }): Promise<{ ok: true; computerId: string; reused: boolean } | PromoteError>;
  wakeComputer(computerId: string): Promise<{ ok: true } | PromoteError>;
  unpackProfile(computerId: string, dog: string, profile: VerifiedProfileSource): Promise<{ ok: true } | PromoteError>;
  commitPlacement(
    dog: string,
    leaseId: string,
    update: { computerId: string; promotedReason: PromotedReason; diskBytes: number; updatedAt: number },
  ): Promise<{ ok: true; placement: DogPlacementRecord } | PromoteError>;
  rollbackLease(dog: string, leaseId: string, now: number): Promise<void>;
  restOnBox(dog: string, savedAtMs?: number): Promise<{ cleaned: boolean; outcome?: Rested }>;
}

export interface PromoteAsk {
  person: string;
  dog: string;
  size: Size;
  reason: PromotedReason;
  leaseId?: string;
  staleMs?: number;
}

export type PromoteOutcome =
  | {
      ok: true;
      dog: string;
      computerId: string;
      placement: DogPlacementRecord;
      alreadyDedicated?: true;
      reusedComputer?: boolean;
      resumedStaleLease?: boolean;
      bytes?: number;
      sha256?: string;
      cleanedOnBox: boolean;
      restOutcome?: Rested;
    }
  | PromoteError;

export async function promoteDogToDedicated(ports: PromotePorts, ask: PromoteAsk): Promise<PromoteOutcome> {
  if (!DOG_ID.test(ask.dog)) {
    return { ok: false, status: 400, code: "invalid_dog", message: "A dog id has 1 to 64 letters, digits, dashes or underscores." };
  }
  const leaseId = ask.leaseId ?? ports.newLeaseId();
  const staleMs = ask.staleMs ?? PROMOTE_LEASE_STALE_MS;
  const leased = await ports.acquireLease(ask.dog, leaseId, ports.now(), staleMs);
  if (leased.status === "already_dedicated") {
    return {
      ok: true,
      dog: ask.dog,
      computerId: leased.record.computerId!,
      placement: leased.record,
      alreadyDedicated: true,
      cleanedOnBox: false,
    };
  }
  if (leased.status === "conflict") {
    return {
      ok: false,
      status: 409,
      code: "promotion_in_progress",
      message: `Promotion for ${ask.dog} is already in progress.`,
    };
  }
  const rollback = async () => {
    await ports.rollbackLease(ask.dog, leaseId, ports.now()).catch(() => undefined);
  };
  let committedPlacement: DogPlacementRecord | undefined;
  let savedAtMs: number | undefined;
  let profile: VerifiedProfileSource;
  let computerId: string;
  let reusedComputer = false;
  try {
    const saved = await ports.ensureSaved(ask.dog);
    if (!saved.ok) {
      await rollback();
      return saved;
    }
    savedAtMs = saved.savedAtMs;
    const loaded = await ports.readProfile(ask.dog);
    if (!loaded.ok) {
      await rollback();
      return loaded;
    }
    profile = loaded.profile;
    const ensured = await ports.ensureComputer({
      dog: ask.dog,
      name: dedicatedComputerName(ask.dog),
      size: ask.size,
      idempotencyKey: promoteIdempotencyKey(ask.person, ask.dog),
      ...(leased.record.computerId ? { existingComputerId: leased.record.computerId } : {}),
    });
    if (!ensured.ok) {
      await rollback();
      return ensured;
    }
    computerId = ensured.computerId;
    reusedComputer = ensured.reused;
    const woken = await ports.wakeComputer(computerId);
    if (!woken.ok) {
      await rollback();
      return woken;
    }
    const unpacked = await ports.unpackProfile(computerId, ask.dog, profile);
    if (!unpacked.ok) {
      await rollback();
      return unpacked;
    }
    const committed = await ports.commitPlacement(ask.dog, leaseId, {
      computerId,
      promotedReason: ask.reason,
      diskBytes: profile.bytes,
      updatedAt: ports.now(),
    });
    if (!committed.ok) {
      await rollback();
      return committed;
    }
    committedPlacement = committed.placement;
  } catch (error) {
    await rollback();
    return {
      ok: false,
      status: 500,
      code: "promote_failed",
      message: error instanceof Error ? error.message : String(error),
    };
  }
  let cleanedOnBox = false;
  let restOutcome: Rested | undefined;
  try {
    const rested = await ports.restOnBox(ask.dog, savedAtMs);
    cleanedOnBox = rested.cleaned;
    restOutcome = rested.outcome;
  } catch {
    cleanedOnBox = false;
  }
  return {
    ok: true,
    dog: ask.dog,
    computerId,
    placement: committedPlacement,
    reusedComputer,
    ...(leased.resumedFrom ? { resumedStaleLease: true } : {}),
    bytes: profile.bytes,
    sha256: profile.sha256,
    cleanedOnBox,
    ...(restOutcome ? { restOutcome } : {}),
  };
}
