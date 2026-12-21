import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { PersonalBox } from "../src/box";
import { HEAVY_DOG_PROMOTE_BYTES } from "../src/box-keeping";
import {
  PROMOTE_LEASE_STALE_MS,
  acquireDogPromoteLease,
  buildPlacementsView,
  commitDogPromotePlacement,
  dedicatedComputerName,
  parsePromoteBody,
  promoteDogToDedicated,
  promoteUnpackScript,
  readVerifiedProfileMetadata,
  rollbackDogPromoteLease,
  unpackProfileToComputer,
  type DogPlacementMap,
  type PromotableComputer,
  type PromotePorts,
  type VerifiedProfileSource,
} from "../src/box-promote";
import { boxRequest, boxRoute, profileKey, shardName, type Placement } from "../src/box-routes";
import { changesBeside } from "../src/box-changes";
import { ComputerRegistry } from "../src/registry";
import { FakeContainer, FakeNamespace, fakeState } from "./fakes";
import { memoryBucket, workerStreams } from "./memory-bucket";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(
      readonly ctx: unknown,
      readonly env: unknown,
    ) {}
  },
  WorkerEntrypoint: class {
    constructor(
      readonly ctx: unknown,
      readonly env: unknown,
    ) {}
  },
}));

const childProcessModule = "node:child_process";
const cryptoModule = "node:crypto";
const fsModule = "node:fs";
const osModule = "node:os";
const pathModule = "node:path";
const processModule = "node:process";
const { execFileSync, spawnSync } = await import(childProcessModule);
const { createHash } = await import(cryptoModule);
const { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } = await import(fsModule);
const { tmpdir } = await import(osModule);
const { dirname, join } = await import(pathModule);
const { env: nodeEnv } = await import(processModule);

beforeAll(workerStreams);

const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempRoots.push(dir);
  return dir;
}

const SHA_A = "a".repeat(64);
const PERSON = "registry";
const DOG = "dog-heavy-1";

interface ModelWorld {
  now: number;
  leaseSeq: number;
  placement: Placement;
  records: DogPlacementMap;
  computers: Map<string, { id: string; name: string; size: string; running: boolean; unpacked: boolean }>;
  boxHasDog: boolean;
  boxSaved: boolean;
  restCalls: number;
  profileSha: string;
  profileBytes: number;
}

type FaultKind =
  | "none"
  | "save_fail"
  | "save_throw"
  | "profile_missing"
  | "create_fail"
  | "create_throw"
  | "wake_fail"
  | "wake_throw"
  | "unpack_fail"
  | "unpack_sha_mismatch"
  | "unpack_throw"
  | "commit_lease_lost"
  | "commit_throw"
  | "rest_kept_working"
  | "rest_throw";

function makeModel(fault: FaultKind = "none", initialRecords: DogPlacementMap = {}) {
  const world: ModelWorld = {
    now: 1_000_000,
    leaseSeq: 0,
    placement: { dogs: { [DOG]: 1 }, used: { [DOG]: 900_000 }, weights: { [DOG]: 2 * 1024 ** 3 } },
    records: structuredClone(initialRecords),
    computers: new Map(),
    boxHasDog: true,
    boxSaved: false,
    restCalls: 0,
    profileSha: SHA_A,
    profileBytes: 2 * 1024 ** 3,
  };
  const ports: PromotePorts = {
    now: () => world.now,
    newLeaseId: () => `lease-${++world.leaseSeq}`,
    acquireLease: async (dog, leaseId, now, staleMs) => {
      const outcome = acquireDogPromoteLease(world.records, world.placement, dog, leaseId, now, staleMs);
      if (outcome.status === "acquired") {
        world.records = outcome.records;
        return { status: "acquired", record: outcome.record, ...(outcome.resumedFrom ? { resumedFrom: outcome.resumedFrom } : {}) };
      }
      return outcome;
    },
    ensureSaved: async () => {
      if (fault === "save_fail") return { ok: false, status: 502, code: "save_failed", message: "box save failed" };
      if (fault === "save_throw") throw new Error("save exploded");
      world.boxSaved = true;
      return { ok: true, presentOnBox: world.boxHasDog, savedAtMs: world.now };
    },
    readProfile: async (dog) => {
      if (fault === "profile_missing") return { ok: false, status: 404, code: "no_profile", message: "missing" };
      return {
        ok: true,
        profile: {
          key: profileKey(PERSON, dog),
          sha256: world.profileSha,
          bytes: world.profileBytes,
          savedAt: new Date(world.now).toISOString(),
        },
      };
    },
    ensureComputer: async (input) => {
      if (fault === "create_fail") return { ok: false, status: 502, code: "start_failed", message: "create failed" };
      if (fault === "create_throw") throw new Error("registry exploded");
      if (input.existingComputerId && world.computers.has(input.existingComputerId)) {
        return { ok: true, computerId: input.existingComputerId, reused: true };
      }
      for (const existing of world.computers.values()) {
        if (existing.name === input.name) return { ok: true, computerId: existing.id, reused: true };
      }
      const id = `cmp_${world.computers.size + 1}`;
      world.computers.set(id, { id, name: input.name, size: input.size, running: false, unpacked: false });
      return { ok: true, computerId: id, reused: false };
    },
    wakeComputer: async (computerId) => {
      if (fault === "wake_fail") return { ok: false, status: 503, code: "computer_asleep", message: "did not wake" };
      if (fault === "wake_throw") throw new Error("wake exploded");
      const target = world.computers.get(computerId)!;
      target.running = true;
      return { ok: true };
    },
    unpackProfile: async (computerId) => {
      if (fault === "unpack_fail") return { ok: false, status: 502, code: "unpack_failed", message: "tar exit 2" };
      if (fault === "unpack_sha_mismatch") return { ok: false, status: 502, code: "checksum_mismatch", message: "sha256 mismatch" };
      if (fault === "unpack_throw") throw new Error("unpack exploded");
      world.computers.get(computerId)!.unpacked = true;
      return { ok: true };
    },
    commitPlacement: async (dog, leaseId, update) => {
      if (fault === "commit_lease_lost") return { ok: false, status: 409, code: "lease_lost", message: "lease stolen" };
      if (fault === "commit_throw") throw new Error("kv write failed");
      const committed = commitDogPromotePlacement(world.records, dog, leaseId, update);
      if (!committed.ok) return committed;
      world.records = committed.records;
      return { ok: true, placement: committed.record };
    },
    rollbackLease: async (dog, leaseId, now) => {
      const rolled = rollbackDogPromoteLease(world.records, dog, leaseId, now);
      if (rolled.changed) world.records = rolled.records;
    },
    restOnBox: async () => {
      world.restCalls += 1;
      if (fault === "rest_kept_working") return { cleaned: false, outcome: { kept: "working" } };
      if (fault === "rest_throw") throw new Error("rest rpc timeout");
      world.boxHasDog = false;
      return { cleaned: true, outcome: { goneBytes: world.profileBytes } };
    },
  };
  return { world, ports };
}

describe("atomic heavy-dog promotion state machine (model-checked fault injection)", () => {
  it("promotes cleanly in strict order and rests the box copy only after placement commits", async () => {
    const { world, ports } = makeModel("none");
    const result = await promoteDogToDedicated(ports, { person: PERSON, dog: DOG, size: "standard", reason: "disk_threshold" });
    expect(result).toMatchObject({
      ok: true,
      dog: DOG,
      computerId: "cmp_1",
      reusedComputer: false,
      cleanedOnBox: true,
      bytes: 2 * 1024 ** 3,
      sha256: SHA_A,
    });
    expect(world.records[DOG]).toEqual({
      dog: DOG,
      tier: "dedicated",
      computerId: "cmp_1",
      diskBytes: 2 * 1024 ** 3,
      promotedReason: "disk_threshold",
      updatedAt: world.now,
    });
    expect(world.records[DOG]?.migrating).toBeUndefined();
    expect(world.boxHasDog).toBe(false);
    expect(world.restCalls).toBe(1);
    expect(world.computers.get("cmp_1")?.unpacked).toBe(true);

    const again = await promoteDogToDedicated(ports, { person: PERSON, dog: DOG, size: "standard", reason: "manual" });
    expect(again).toMatchObject({ ok: true, alreadyDedicated: true, computerId: "cmp_1", cleanedOnBox: false });
    expect(world.computers.size).toBe(1);
    expect(world.restCalls).toBe(1);
  });

  it.each<[FaultKind, string]>([
    ["save_fail", "save_failed"],
    ["save_throw", "promote_failed"],
    ["profile_missing", "no_profile"],
    ["create_fail", "start_failed"],
    ["create_throw", "promote_failed"],
    ["wake_fail", "computer_asleep"],
    ["wake_throw", "promote_failed"],
    ["unpack_fail", "unpack_failed"],
    ["unpack_sha_mismatch", "checksum_mismatch"],
    ["unpack_throw", "promote_failed"],
    ["commit_lease_lost", "lease_lost"],
    ["commit_throw", "promote_failed"],
  ])("on %s: rolls back migrating lease, keeps tier shared, and NEVER rests or touches box data", async (fault, expectedCode) => {
    const { world, ports } = makeModel(fault);
    const result = await promoteDogToDedicated(ports, { person: PERSON, dog: DOG, size: "standard", reason: "manual" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe(expectedCode);
    expect(world.records[DOG]?.tier).toBe("shared");
    expect(world.records[DOG]?.migrating).toBeUndefined();
    expect(world.boxHasDog).toBe(true);
    expect(world.restCalls).toBe(0);
  });

  it("keeps dedicated placement safely committed when post-commit box rest fails or dog is still working", async () => {
    for (const fault of ["rest_kept_working", "rest_throw"] as const) {
      const { world, ports } = makeModel(fault);
      const result = await promoteDogToDedicated(ports, { person: PERSON, dog: DOG, size: "standard", reason: "repository" });
      expect(result).toMatchObject({ ok: true, dog: DOG, computerId: "cmp_1", cleanedOnBox: false });
      expect(world.records[DOG]?.tier).toBe("dedicated");
      expect(world.records[DOG]?.computerId).toBe("cmp_1");
      expect(world.records[DOG]?.migrating).toBeUndefined();
      expect(world.restCalls).toBe(1);
    }
  });

  it("rejects concurrent conflicting promotion with 409 and resumes stale leases (>30 min) without creating orphan computers", async () => {
    const activeLease: DogPlacementMap = {
      [DOG]: {
        dog: DOG,
        tier: "shared",
        shard: 1,
        migrating: { to: "dedicated", leaseId: "lease-other", startedAt: 1_000_000 - PROMOTE_LEASE_STALE_MS + 10_000 },
        updatedAt: 1_000_000 - PROMOTE_LEASE_STALE_MS + 10_000,
      },
    };
    const active = makeModel("none", activeLease);
    const conflict = await promoteDogToDedicated(active.ports, { person: PERSON, dog: DOG, size: "standard", reason: "manual" });
    expect(conflict).toMatchObject({ ok: false, status: 409, code: "promotion_in_progress" });
    expect(active.world.records[DOG]?.migrating?.leaseId).toBe("lease-other");
    expect(active.world.restCalls).toBe(0);

    const staleLease: DogPlacementMap = {
      [DOG]: {
        dog: DOG,
        tier: "shared",
        shard: 1,
        migrating: { to: "dedicated", leaseId: "lease-stale", startedAt: 1_000_000 - PROMOTE_LEASE_STALE_MS - 1 },
        updatedAt: 1_000_000 - PROMOTE_LEASE_STALE_MS - 1,
      },
    };
    const stale = makeModel("none", staleLease);
    stale.world.computers.set("cmp_existing", { id: "cmp_existing", name: dedicatedComputerName(DOG), size: "standard", running: true, unpacked: false });
    const resumed = await promoteDogToDedicated(stale.ports, { person: PERSON, dog: DOG, size: "standard", reason: "disk_threshold" });
    expect(resumed).toMatchObject({ ok: true, computerId: "cmp_existing", reusedComputer: true, resumedStaleLease: true, cleanedOnBox: true });
    expect(stale.world.computers.size).toBe(1);
    expect(stale.world.records[DOG]?.tier).toBe("dedicated");
  });

  it("reuses the deterministically named computer on retry after unpack failure and fences stale commits/rollbacks", async () => {
    const first = makeModel("unpack_fail");
    const failed = await promoteDogToDedicated(first.ports, { person: PERSON, dog: DOG, size: "standard", reason: "manual" });
    expect(failed.ok).toBe(false);
    expect(first.world.computers.size).toBe(1);
    expect(first.world.records[DOG]?.tier).toBe("shared");
    expect(first.world.records[DOG]?.migrating).toBeUndefined();

    const retry = makeModel("none", first.world.records);
    for (const [id, comp] of first.world.computers) retry.world.computers.set(id, { ...comp });
    const succeeded = await promoteDogToDedicated(retry.ports, { person: PERSON, dog: DOG, size: "standard", reason: "manual" });
    expect(succeeded).toMatchObject({ ok: true, computerId: "cmp_1", reusedComputer: true, cleanedOnBox: true });
    expect(retry.world.computers.size).toBe(1);

    const committed = commitDogPromotePlacement(retry.world.records, DOG, "lease-stale", {
      computerId: "cmp_other",
      promotedReason: "manual",
      updatedAt: 2_000_000,
    });
    expect(committed).toMatchObject({ ok: false, status: 409, code: "lease_lost" });

    const rolled = rollbackDogPromoteLease(retry.world.records, DOG, "lease-stale", 2_000_000);
    expect(rolled.changed).toBe(false);
    expect(rolled.records[DOG]?.tier).toBe("dedicated");
  });
});

describe("real-filesystem streaming unpack with SHA-256 verification and chromium transform", () => {
  function fsComputer(homeDir: string, mutateAfterWrite?: (path: string) => void): PromotableComputer {
    return {
      describe: async () => ({ ok: true, value: { id: "cmp_real", name: "dedicated-dog", size: "standard", state: "running", createdAt: "", lastActiveAt: "" } }),
      wake: async () => ({ ok: true, value: { id: "cmp_real", name: "dedicated-dog", size: "standard", state: "running", createdAt: "", lastActiveAt: "" } }),
      writeFile: async (filePath, bytes) => {
        mkdirSync(dirname(filePath), { recursive: true });
        writeFileSync(filePath, bytes);
        mutateAfterWrite?.(filePath);
        return { ok: true, value: { ok: true as const } };
      },
      exec: async (input) => {
        const res = spawnSync("bash", ["-c", input.command], { encoding: "utf8", env: { ...nodeEnv, HOME: homeDir } });
        return { ok: true, value: { exitCode: res.status ?? 1, stdout: res.stdout, stderr: res.stderr, timedOut: false } };
      },
    };
  }

  function makeBoxProfileArchives(root: string, dog: string) {
    const srcBox = join(root, "src-box");
    const home = join(srcBox, dog, "home");
    const chrom = join(srcBox, dog, "chromium", "Default");
    mkdirSync(join(home, "project", "src"), { recursive: true });
    mkdirSync(chrom, { recursive: true });
    writeFileSync(join(home, "notes.txt"), "initial-notes");
    writeFileSync(join(home, ".bashrc"), "export DOG_OK=1\n");
    writeFileSync(join(home, "project", "src", "index.ts"), "export const x = 1;\n");
    symlinkSync("notes.txt", join(home, "notes-link.txt"));
    writeFileSync(join(chrom, "Cookies"), "cookie-v1");

    const wholeFile = join(root, "whole.tgz");
    const snarFile = join(root, "base.snar");
    execFileSync("tar", ["-cf", wholeFile, `--listed-incremental=${snarFile}`, "--no-check-device", "--use-compress-program=gzip -1", "-C", srcBox, dog]);

    writeFileSync(join(home, "notes.txt"), "updated-notes");
    writeFileSync(join(home, "added.txt"), "incremental-addition");
    writeFileSync(join(chrom, "Cookies"), "cookie-v2");
    const later = new Date(Date.now() + 10_000);
    for (const changed of [join(home, "notes.txt"), join(chrom, "Cookies")]) utimesSync(changed, later, later);
    const incSnar = join(root, "inc.snar");
    writeFileSync(incSnar, readFileSync(snarFile));
    const changesFile = join(root, "changes.tgz");
    execFileSync("tar", ["-cf", changesFile, `--listed-incremental=${incSnar}`, "--no-check-device", "--use-compress-program=gzip -1", "-C", srcBox, dog]);

    const wholeBytes = new Uint8Array(readFileSync(wholeFile));
    const changesBytes = new Uint8Array(readFileSync(changesFile));
    const wholeSha = createHash("sha256").update(wholeBytes).digest("hex");
    const changesSha = createHash("sha256").update(changesBytes).digest("hex");
    return { wholeBytes, wholeSha, changesBytes, changesSha };
  }

  it("streams multi-part R2 whole+changes archives, verifies SHA-256 before unpacking, preserves chromium and existing xfce config", async () => {
    const root = makeTempDir("laterdog-promote-unpack-");
    const targetHome = join(root, "dedicated-home");
    mkdirSync(join(targetHome, ".config", "xfce4"), { recursive: true });
    writeFileSync(join(targetHome, ".config", "xfce4", "panel.xml"), "keep-desktop");

    const { wholeBytes, wholeSha, changesBytes, changesSha } = makeBoxProfileArchives(root, DOG);
    const bucket = memoryBucket();
    const key = profileKey(PERSON, DOG);
    const savedAt = "2026-12-21T10:00:00.000Z";
    bucket.objects.set(key, { bytes: wholeBytes, customMetadata: { sha256: wholeSha, savedAt }, uploaded: new Date(savedAt) });
    bucket.objects.set(changesBeside(key, wholeSha), {
      bytes: changesBytes,
      customMetadata: { sha256: changesSha, over: wholeSha, savedAt },
      uploaded: new Date(savedAt),
    });

    const verified = await readVerifiedProfileMetadata(bucket, key);
    expect(verified.ok).toBe(true);
    if (!verified.ok) return;
    expect(verified.profile.changes?.sha256).toBe(changesSha);

    const computer = fsComputer(targetHome);
    const result = await unpackProfileToComputer(computer, bucket, DOG, verified.profile, { chunkBytes: 256, homeDir: targetHome });
    expect(result).toEqual({ ok: true });
    expect(readFileSync(join(targetHome, "notes.txt"), "utf8")).toBe("updated-notes");
    expect(readFileSync(join(targetHome, "added.txt"), "utf8")).toBe("incremental-addition");
    expect(readFileSync(join(targetHome, ".bashrc"), "utf8")).toBe("export DOG_OK=1\n");
    expect(readFileSync(join(targetHome, "project", "src", "index.ts"), "utf8")).toBe("export const x = 1;\n");
    expect(readlinkSync(join(targetHome, "notes-link.txt"))).toBe("notes.txt");
    expect(readFileSync(join(targetHome, ".config", "chromium", "Default", "Cookies"), "utf8")).toBe("cookie-v2");
    expect(readFileSync(join(targetHome, ".config", "xfce4", "panel.xml"), "utf8")).toBe("keep-desktop");
    expect(existsSync(join(targetHome, `.laterdog-promote-${DOG}`))).toBe(false);
  });

  it("refuses worker-side and container-side SHA-256 mismatch BEFORE unpacking a single file", async () => {
    const root = makeTempDir("laterdog-promote-corrupt-");
    const { wholeBytes, wholeSha } = makeBoxProfileArchives(root, DOG);
    const bucket = memoryBucket();
    const key = profileKey(PERSON, DOG);
    const corrupted = new Uint8Array(wholeBytes);
    corrupted[0] = corrupted[0]! ^ 0xff;
    bucket.objects.set(key, { bytes: corrupted, customMetadata: { sha256: wholeSha, savedAt: "2026-12-21T10:00:00.000Z" }, uploaded: new Date() });

    const home1 = join(root, "home-worker-mismatch");
    mkdirSync(home1, { recursive: true });
    const profile: VerifiedProfileSource = { key, sha256: wholeSha, bytes: corrupted.byteLength, savedAt: "2026-12-21T10:00:00.000Z" };
    const workerMismatch = await unpackProfileToComputer(fsComputer(home1), bucket, DOG, profile, { chunkBytes: 512, homeDir: home1 });
    expect(workerMismatch).toMatchObject({ ok: false, code: "checksum_mismatch" });
    expect(existsSync(join(home1, "notes.txt"))).toBe(false);
    expect(existsSync(join(home1, `.laterdog-promote-${DOG}`))).toBe(false);

    bucket.objects.set(key, { bytes: wholeBytes, customMetadata: { sha256: wholeSha, savedAt: "2026-12-21T10:00:00.000Z" }, uploaded: new Date() });
    const home2 = join(root, "home-container-mismatch");
    mkdirSync(home2, { recursive: true });
    const tamperOnce = fsComputer(home2, (filePath) => {
      if (filePath.endsWith("whole.part.0000")) {
        const data = readFileSync(filePath);
        data[0] = data[0]! ^ 0x55;
        writeFileSync(filePath, data);
      }
    });
    const containerMismatch = await unpackProfileToComputer(tamperOnce, bucket, DOG, { ...profile, bytes: wholeBytes.byteLength }, { chunkBytes: 512, homeDir: home2 });
    expect(containerMismatch).toMatchObject({ ok: false, code: "checksum_mismatch" });
    expect(existsSync(join(home2, "notes.txt"))).toBe(false);
    expect(existsSync(join(home2, `.laterdog-promote-${DOG}`))).toBe(false);

    expect(() => promoteUnpackScript("../bad", { sha256: SHA_A, parts: 1 })).toThrow();
    expect(() => promoteUnpackScript(DOG, { sha256: "not-hex", parts: 1 })).toThrow();
  });
});

describe("placements and promote routes", () => {
  it("parses routes, validates promote request payloads, and builds deterministic computer names", () => {
    expect(boxRoute("GET", "/v1/box/placements")).toEqual({ op: "placements" });
    expect(boxRoute("POST", "/v1/box/placements")).toEqual({ op: "method_not_allowed", allow: ["GET"] });
    expect(boxRoute("POST", "/v1/box/desktops/dog-1/promote")).toEqual({ op: "promote", dog: "dog-1" });
    expect(boxRoute("GET", "/v1/box/desktops/dog-1/promote")).toEqual({ op: "method_not_allowed", allow: ["POST"] });

    expect(parsePromoteBody(undefined)).toEqual({ ok: true, value: { size: "standard", reason: "manual" } });
    expect(parsePromoteBody({ size: "large", reason: "disk_threshold" })).toEqual({ ok: true, value: { size: "large", reason: "disk_threshold" } });
    expect(parsePromoteBody({ size: "giant" })).toMatchObject({ ok: false, refusal: { status: 400, code: "invalid_size" } });
    expect(parsePromoteBody({ reason: "bogus" })).toMatchObject({ ok: false, refusal: { status: 400, code: "invalid_reason" } });
    expect(parsePromoteBody("not-object")).toMatchObject({ ok: false, refusal: { status: 400, code: "invalid_body" } });

    expect(dedicatedComputerName("dog-1")).toBe("dedicated-dog-1");
    const longDog = "a".repeat(64);
    expect(dedicatedComputerName(longDog).length).toBeLessThanOrEqual(64);
    expect(dedicatedComputerName(longDog)).toBe(dedicatedComputerName(longDog));
    expect(dedicatedComputerName(longDog)).not.toBe(dedicatedComputerName(`${"a".repeat(63)}b`));
  });

  it("returns placements and sorted promotionCandidates from GET /v1/box/placements without waking the box", async () => {
    const bucket = memoryBucket();
    const bigBytes = HEAVY_DOG_PROMOTE_BYTES + 1024;
    const hugeBytes = HEAVY_DOG_PROMOTE_BYTES + 500_000;
    const savedAt = "2026-12-21T08:00:00.000Z";
    const putMeta = (dog: string, size: number) => {
      bucket.objects.set(profileKey(PERSON, dog), { bytes: new Uint8Array(1), customMetadata: { sha256: SHA_A, savedAt }, uploaded: new Date(savedAt) });
      return size;
    };
    putMeta("dog-small", 10);
    const view = buildPlacementsView({
      placement: { dogs: { "dog-big": 0, "dog-huge": 1, "dog-small": 0, "dog-done": 0 }, used: { "dog-small": 123 } },
      records: {
        "dog-done": { dog: "dog-done", tier: "dedicated", computerId: "cmp_done", diskBytes: hugeBytes, promotedReason: "disk_threshold", updatedAt: 999 },
      },
      saved: [
        { dog: "dog-small", bytes: 1024, sha256: SHA_A, savedAt },
        { dog: "dog-big", bytes: bigBytes, sha256: SHA_A, savedAt },
        { dog: "dog-huge", bytes: hugeBytes - 1000, changesBytes: 1000, sha256: SHA_A, savedAt },
        { dog: "dog-done", bytes: hugeBytes, sha256: SHA_A, savedAt },
      ],
    });
    expect(view.heavyThresholdBytes).toBe(HEAVY_DOG_PROMOTE_BYTES);
    expect(view.promotionCandidates).toEqual([
      { dog: "dog-huge", shard: 1, bytes: hugeBytes, savedAt },
      { dog: "dog-big", shard: 0, bytes: bigBytes, savedAt },
    ]);
    expect(view.placements["dog-done"]?.tier).toBe("dedicated");
    expect(view.placements["dog-small"]).toMatchObject({ dog: "dog-small", tier: "shared", shard: 0, diskBytes: 1024 });
    expect(view.shards).toEqual([
      { shard: 0, dogs: 2, bytes: bigBytes + 1024 },
      { shard: 1, dogs: 1, bytes: hugeBytes },
    ]);

    const directory = {
      placements: async () => ({ dogs: { "dog-small": 0 } }),
      dogPlacements: async () => ({}),
      ensure: () => { throw new Error("box should not wake"); },
    };
    const boxes = { idFromName: (name: string) => name, get: () => directory } as never;
    const owner = { person: PERSON, trial: false, computers: async () => [], computer: () => { throw new Error("no computer"); } };
    const response = await boxRequest({ op: "placements" }, new Request("https://x/v1/box/placements"), { boxes, state: bucket }, owner);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { heavyThresholdBytes: number; dogs: Record<string, number>; promotionCandidates: unknown[] };
    expect(body.heavyThresholdBytes).toBe(HEAVY_DOG_PROMOTE_BYTES);
    expect(body.dogs).toEqual({ "dog-small": 0 });
    expect(body.promotionCandidates).toEqual([]);
  });

  it("handles POST /v1/box/desktops/:dog/promote conflicts (409), idempotency (200), kept-open JSON, and RPC rollback", async () => {
    const rollbacks: Array<{ dog: string; leaseId: string }> = [];
    let leaseBehavior: "conflict" | "already_dedicated" | "ok" | "throw" = "conflict";
    const directory = {
      acquirePromoteLease: async (dog: string, leaseId: string) => {
        if (leaseBehavior === "conflict") return { status: "conflict", migrating: { to: "dedicated", leaseId: "other", startedAt: Date.now() } };
        if (leaseBehavior === "already_dedicated") return { status: "already_dedicated", record: { dog, tier: "dedicated", computerId: "cmp_9", updatedAt: 1 } };
        return { status: "acquired", record: { dog, tier: "shared", migrating: { to: "dedicated", leaseId, startedAt: Date.now() }, updatedAt: 1 } };
      },
      promoteDog: async (_person: string, dog: string) => {
        if (leaseBehavior === "throw") throw new Error("do crash");
        return { ok: true, dog, computerId: "cmp_42", placement: { dog, tier: "dedicated", computerId: "cmp_42", promotedReason: "manual", updatedAt: 2 }, cleanedOnBox: true };
      },
      rollbackPromoteLease: async (dog: string, leaseId: string) => {
        rollbacks.push({ dog, leaseId });
        return true;
      },
    };
    const boxes = { idFromName: (name: string) => name, get: () => directory } as never;
    const owner = { person: PERSON, trial: false, computers: async () => [], computer: () => { throw new Error("no computer"); } };
    const call = (body = "") => boxRequest({ op: "promote", dog: "dog-1" }, new Request("https://x/v1/box/desktops/dog-1/promote", { method: "POST", body }), { boxes, state: memoryBucket() }, owner);

    expect((await call("{")).status).toBe(400);
    expect((await call(JSON.stringify({ size: "nope" }))).status).toBe(400);

    const conflict = await call();
    expect(conflict.status).toBe(409);
    expect(((await conflict.json()) as { error: { code: string } }).error.code).toBe("promotion_in_progress");

    leaseBehavior = "already_dedicated";
    const already = await call();
    expect(already.status).toBe(200);
    expect(await already.json()).toMatchObject({ ok: true, alreadyDedicated: true, computerId: "cmp_9" });

    leaseBehavior = "ok";
    const promoted = await call(JSON.stringify({ size: "standard", reason: "disk_threshold" }));
    expect(promoted.status).toBe(200);
    expect(JSON.parse(await promoted.text())).toMatchObject({ ok: true, dog: "dog-1", computerId: "cmp_42", cleanedOnBox: true });

    leaseBehavior = "throw";
    const crashed = await call();
    expect(JSON.parse(await crashed.text())).toMatchObject({ ok: false, error: { code: "promote_failed", status: 500 } });
    expect(rollbacks).toHaveLength(1);
    expect(rollbacks[0]?.dog).toBe("dog-1");
  });

  it("promotes a rested dog placed on shard 1 end-to-end through PersonalBox, ComputerRegistry, and DogComputer", async () => {
    const root = makeTempDir("laterdog-promote-e2e-");
    const srcBox = join(root, "src-box");
    mkdirSync(join(srcBox, "dog-shard1", "home"), { recursive: true });
    mkdirSync(join(srcBox, "dog-shard1", "chromium", "Default"), { recursive: true });
    writeFileSync(join(srcBox, "dog-shard1", "home", "app.txt"), "from-shard-1");
    writeFileSync(join(srcBox, "dog-shard1", "chromium", "Default", "Cookies"), "shard1-cookie");
    const archivePath = join(root, "dog-shard1.tgz");
    execFileSync("tar", ["-czf", archivePath, "-C", srcBox, "dog-shard1"]);
    const archiveBytes = new Uint8Array(readFileSync(archivePath));
    const archiveSha = createHash("sha256").update(archiveBytes).digest("hex");

    const bucket = memoryBucket();
    const savedAt = "2026-12-21T09:00:00.000Z";
    bucket.objects.set(profileKey(PERSON, "dog-shard1"), {
      bytes: archiveBytes,
      customMetadata: { sha256: archiveSha, savedAt },
      uploaded: new Date(savedAt),
    });

    const targetHome = join(root, "dedicated-computer-home");
    mkdirSync(targetHome, { recursive: true });
    const alarms: Array<{ alarm: number | null; fire: () => Promise<void> }> = [];
    const env: Record<string, unknown> = { BOX_STATE: bucket };
    const typedEnv = env as unknown as Env;

    const registries = new FakeNamespace(alarms, (_name, slot) => new ComputerRegistry(fakeState(slot), typedEnv));
    const computerViews = new Map<string, { id: string; name: string; size: "standard"; state: "running"; createdAt: string; lastActiveAt: string }>();
    const computers = new FakeNamespace(alarms, (id) => ({
      init: async (input: { id: string; name: string; size: "standard" }) => {
        const view = { id: input.id, name: input.name, size: input.size, state: "running" as const, createdAt: savedAt, lastActiveAt: savedAt };
        computerViews.set(id, view);
        return { ok: true as const, value: view };
      },
      describe: async () => {
        const view = computerViews.get(id);
        return view ? { ok: true as const, value: view } : { ok: false as const, refusal: { status: 404, code: "not_found", message: "missing" } };
      },
      wake: async () => ({ ok: true as const, value: computerViews.get(id)! }),
      remove: async () => {
        computerViews.delete(id);
        return { ok: true as const, value: { deleted: true as const } };
      },
      writeFile: async (filePath: string, bytes: Uint8Array) => {
        const mapped = filePath.replace(/^\/home\/dog/, targetHome);
        mkdirSync(dirname(mapped), { recursive: true });
        writeFileSync(mapped, bytes);
        return { ok: true as const, value: { ok: true as const } };
      },
      exec: async (input: { command: string }) => {
        const cmd = input.command.replaceAll("/home/dog", targetHome);
        const res = spawnSync("bash", ["-c", cmd], { encoding: "utf8", env: { ...nodeEnv, HOME: targetHome } });
        return { ok: true as const, value: { exitCode: res.status ?? 1, stdout: res.stdout, stderr: res.stderr, timedOut: false } };
      },
    }));

    const shardContainers = new Map<string, FakeContainer>();
    const boxes = new FakeNamespace(alarms, (name, slot) => {
      const container = new FakeContainer();
      shardContainers.set(name, container);
      return new PersonalBox(fakeState(slot, container), typedEnv);
    });
    Object.assign(env, { BOX: boxes, REGISTRY: registries, COMPUTER: computers });

    const dirBox = boxes.named(shardName(PERSON, 0));
    const dirState = (boxes.instances.get(shardName(PERSON, 0)) as unknown as { ctx: DurableObjectState }).ctx;
    dirState.storage.kv.put("placement", { dogs: { "dog-shard1": 1 }, used: { "dog-shard1": Date.now() }, weights: { "dog-shard1": archiveBytes.byteLength } });

    const outcome = await dirBox.promoteDog(PERSON, "dog-shard1", { size: "standard", reason: "disk_threshold" });
    expect(outcome).toMatchObject({
      ok: true,
      dog: "dog-shard1",
      reusedComputer: false,
      cleanedOnBox: true,
      bytes: archiveBytes.byteLength,
      sha256: archiveSha,
    });
    expect(readFileSync(join(targetHome, "app.txt"), "utf8")).toBe("from-shard-1");
    expect(readFileSync(join(targetHome, ".config", "chromium", "Default", "Cookies"), "utf8")).toBe("shard1-cookie");
    const placements = await dirBox.dogPlacements();
    expect(placements["dog-shard1"]).toMatchObject({
      dog: "dog-shard1",
      tier: "dedicated",
      promotedReason: "disk_threshold",
      diskBytes: archiveBytes.byteLength,
    });
    expect(placements["dog-shard1"]?.migrating).toBeUndefined();
    expect(placements["dog-shard1"]?.computerId).toBe(outcome.ok ? outcome.computerId : "");
  });
});
