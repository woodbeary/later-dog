import { afterEach, describe, expect, it, vi } from "vitest";
import { BOX_INSTANCE, PersonalBox, boxInstance, boxInstanceKey } from "../src/box";
import { homeScript } from "../src/box-machine";
import { DEFAULT_DOG_QUOTA_BYTES, dogQuotaBytes, parseDogQuotaUsage, readDogQuotaUsageScript, subvolumeAndQuotaScript } from "../src/box-quota";
import { SHARD_WEIGHT_TARGET_BYTES, placeIn, type Placement } from "../src/box-routes";
import { FakeContainer, fakeState, loneBoxes } from "./fakes";

const childProcessModule = "node:child_process";
const fsModule = "node:fs";
const osModule = "node:os";
const pathModule = "node:path";
const processModule = "node:process";
const { execFileSync, spawnSync } = await import(childProcessModule);
const { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } = await import(fsModule);
const { tmpdir } = await import(osModule);
const { join } = await import(pathModule);
const { env: nodeEnv } = await import(processModule);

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

const tempRoots: string[] = [];

afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempRoots.push(dir);
  return dir;
}

describe("per-dog btrfs subvolumes and configurable quotas", () => {
  it("defaults to 1.5 GiB and parses BOX_DOG_QUOTA_BYTES safely including 0 to disable enforcement", () => {
    expect(DEFAULT_DOG_QUOTA_BYTES).toBe(1.5 * 1024 ** 3);
    expect(dogQuotaBytes()).toBe(DEFAULT_DOG_QUOTA_BYTES);
    expect(dogQuotaBytes({ BOX_DOG_QUOTA_BYTES: "" })).toBe(DEFAULT_DOG_QUOTA_BYTES);
    expect(dogQuotaBytes({ BOX_DOG_QUOTA_BYTES: "0" })).toBe(0);
    expect(dogQuotaBytes({ BOX_DOG_QUOTA_BYTES: "2147483648" })).toBe(2147483648);
    expect(dogQuotaBytes({ BOX_DOG_QUOTA_BYTES: "-5" })).toBe(DEFAULT_DOG_QUOTA_BYTES);
    expect(dogQuotaBytes({ BOX_DOG_QUOTA_BYTES: "abc" })).toBe(DEFAULT_DOG_QUOTA_BYTES);
  });

  it("refuses unsafe paths and generates valid quota scripts", () => {
    expect(() => subvolumeAndQuotaScript("/home/dog/../etc")).toThrow(/Invalid home path/);
    expect(() => subvolumeAndQuotaScript("/")).toThrow(/Invalid home path/);
    expect(() => subvolumeAndQuotaScript("/home/dog/box/a;rm -rf /")).toThrow(/Invalid home path/);
    expect(() => readDogQuotaUsageScript("/home/../etc")).toThrow(/Invalid profiles path/);

    const enforced = subvolumeAndQuotaScript("/home/dog/box/dog-1", 1024 * 1024 * 512);
    expect(enforced).toContain("btrfs subvolume create");
    expect(enforced).toContain("btrfs quota enable");
    expect(enforced).toContain(`btrfs qgroup limit ${1024 * 1024 * 512}`);

    const disabled = subvolumeAndQuotaScript("/home/dog/box/dog-1", 0);
    expect(disabled).toContain("btrfs subvolume create");
    expect(disabled).toContain("btrfs qgroup limit none");
    expect(disabled).not.toContain("btrfs quota enable");
  });

  it("integrates into homeScript inside the per-dog flock before directory setup", () => {
    const script = homeScript({ name: "dog-1", uid: 30001 }, DEFAULT_DOG_QUOTA_BYTES);
    expect(script.indexOf("flock -x 9")).toBeLessThan(script.indexOf("btrfs subvolume create"));
    expect(script.indexOf("btrfs subvolume create")).toBeLessThan(script.indexOf("install -d -o 30001 -g 30001 -m 700 '/home/dog/box/dog-1'"));
    expect(script).toContain(`btrfs qgroup limit ${DEFAULT_DOG_QUOTA_BYTES}`);
    expect(script).not.toMatch(/\b1000\b/);
    expect(homeScript({ name: "dog-1", uid: 30001 }, 0)).toContain("btrfs qgroup limit none");
  });

  it("falls back cleanly to mkdir -p on non-btrfs filesystems and preserves existing directories under set -e", () => {
    const root = makeTempDir("laterdog-quota-fallback-");
    const target = join(root, "box", "dog-new");
    const created = spawnSync("bash", ["-e", "-c", subvolumeAndQuotaScript(target, DEFAULT_DOG_QUOTA_BYTES)], { encoding: "utf8" });
    expect(created.status).toBe(0);
    expect(existsSync(target)).toBe(true);
    expect(created.stderr).toContain("btrfs unavailable");

    const existing = join(root, "box", "dog-existing");
    mkdirSync(existing, { recursive: true });
    writeFileSync(join(existing, "keep.txt"), "intact");
    const kept = spawnSync("bash", ["-e", "-c", subvolumeAndQuotaScript(existing, DEFAULT_DOG_QUOTA_BYTES)], { encoding: "utf8" });
    expect(kept.status).toBe(0);
    expect(readFileSync(join(existing, "keep.txt"), "utf8")).toBe("intact");
  });

  it("creates btrfs subvolumes, applies or disables qgroup limits, and fails open when btrfs/qgroups error", () => {
    const root = makeTempDir("laterdog-quota-btrfs-");
    const bin = join(root, "bin");
    const logFile = join(root, "btrfs.log");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "stat"), "#!/bin/sh\necho btrfs\n");
    chmodSync(join(bin, "stat"), 0o755);
    writeFileSync(
      join(bin, "btrfs"),
      [
        "#!/bin/sh",
        `echo "$@" >> '${logFile}'`,
        'if [ "$1" = "subvolume" ] && [ "$2" = "create" ]; then',
        '  if [ "${FAIL_SUBVOL:-0}" = "1" ]; then exit 1; fi',
        '  mkdir -p "$3" && touch "$3/.is-subvol"',
        "  exit 0",
        "fi",
        'if [ "$1" = "subvolume" ] && [ "$2" = "show" ]; then',
        '  [ -f "$3/.is-subvol" ] || exit 1',
        '  echo "Subvolume ID: 257"',
        "  exit 0",
        "fi",
        'if [ "$1" = "quota" ] && [ "$2" = "enable" ]; then exit 0; fi',
        'if [ "$1" = "qgroup" ] && [ "$2" = "limit" ]; then',
        '  if [ "${FAIL_QGROUP:-0}" = "1" ]; then exit 1; fi',
        "  exit 0",
        "fi",
        "exit 0",
      ].join("\n"),
    );
    chmodSync(join(bin, "btrfs"), 0o755);
    const env = { ...nodeEnv, PATH: `${bin}:${nodeEnv.PATH ?? ""}` };

    const dog1 = join(root, "box", "dog-1");
    const r1 = spawnSync("bash", ["-e", "-c", subvolumeAndQuotaScript(dog1, 2048)], { encoding: "utf8", env });
    expect(r1.status).toBe(0);
    expect(existsSync(join(dog1, ".is-subvol"))).toBe(true);
    expect(readFileSync(logFile, "utf8")).toContain(`subvolume create ${dog1}`);
    expect(readFileSync(logFile, "utf8")).toContain(`qgroup limit 2048 ${dog1}`);

    const dog0 = join(root, "box", "dog-disabled");
    const r0 = spawnSync("bash", ["-e", "-c", subvolumeAndQuotaScript(dog0, 0)], { encoding: "utf8", env });
    expect(r0.status).toBe(0);
    expect(readFileSync(logFile, "utf8")).toContain(`qgroup limit none ${dog0}`);

    const dogNoQg = join(root, "box", "dog-no-qg");
    const rNoQg = spawnSync("bash", ["-e", "-c", subvolumeAndQuotaScript(dogNoQg, 4096)], { encoding: "utf8", env: { ...env, FAIL_QGROUP: "1" } });
    expect(rNoQg.status).toBe(0);
    expect(existsSync(join(dogNoQg, ".is-subvol"))).toBe(true);
    expect(rNoQg.stderr).toContain("btrfs qgroup limit unavailable");

    const dogFailSub = join(root, "box", "dog-fail-sub");
    const rFailSub = spawnSync("bash", ["-e", "-c", subvolumeAndQuotaScript(dogFailSub, 4096)], { encoding: "utf8", env: { ...env, FAIL_SUBVOL: "1" } });
    expect(rFailSub.status).toBe(0);
    expect(existsSync(dogFailSub)).toBe(true);
    expect(rFailSub.stderr).toContain("falling back to directory");

    const dogLegacy = join(root, "box", "dog-legacy");
    mkdirSync(dogLegacy, { recursive: true });
    writeFileSync(join(dogLegacy, "notes.txt"), "precious");
    const rLegacy = spawnSync("bash", ["-e", "-c", subvolumeAndQuotaScript(dogLegacy, 4096)], { encoding: "utf8", env });
    expect(rLegacy.status).toBe(0);
    expect(readFileSync(join(dogLegacy, "notes.txt"), "utf8")).toBe("precious");
    expect(rLegacy.stderr).toContain("existing directory; skipping subvolume quota");
  });

  it("reads per-dog usage via du fallback on non-btrfs and via btrfs qgroups when available", () => {
    const root = makeTempDir("laterdog-quota-usage-");
    const profiles = join(root, "profiles");
    mkdirSync(join(profiles, "dog-a", "home"), { recursive: true });
    mkdirSync(join(profiles, "dog-b", "home"), { recursive: true });
    mkdirSync(join(profiles, ".incoming-dog-c"), { recursive: true });
    writeFileSync(join(profiles, "dog-a", "home", "a.bin"), new Uint8Array(16 * 1024));
    writeFileSync(join(profiles, "dog-b", "home", "b.bin"), new Uint8Array(8 * 1024));
    symlinkSync(join(profiles, "dog-a"), join(profiles, "dog-link"));

    const duOut = execFileSync("bash", ["-c", readDogQuotaUsageScript(profiles)], { encoding: "utf8" });
    const parsedDu = parseDogQuotaUsage(duOut);
    expect(parsedDu.map((row) => row.dog).sort()).toEqual(["dog-a", "dog-b"]);
    expect(parsedDu.every((row) => row.source === "du" && row.limitBytes === null && row.usedBytes > 0)).toBe(true);

    const bin = join(root, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "stat"), "#!/bin/sh\necho btrfs\n");
    chmodSync(join(bin, "stat"), 0o755);
    writeFileSync(
      join(bin, "btrfs"),
      [
        "#!/bin/sh",
        'if [ "$1" = "qgroup" ] && [ "$2" = "show" ]; then',
        '  printf "Qgroupid Referenced Exclusive Max referenced\\n"',
        '  printf "0/257 104857600 104857600 1610612736\\n"',
        '  printf "0/258 52428800 52428800 none\\n"',
        "  exit 0",
        "fi",
        'if [ "$1" = "subvolume" ] && [ "$2" = "show" ]; then',
        '  case "$3" in',
        '    */dog-a) echo "Subvolume ID: 257"; exit 0 ;;',
        '    */dog-b) echo "Subvolume ID: 258"; exit 0 ;;',
        "    *) exit 1 ;;",
        "  esac",
        "fi",
        "exit 1",
      ].join("\n"),
    );
    chmodSync(join(bin, "btrfs"), 0o755);
    mkdirSync(join(profiles, "dog-regular", "home"), { recursive: true });
    writeFileSync(join(profiles, "dog-regular", "home", "f.bin"), new Uint8Array(4096));

    const qgOut = execFileSync("bash", ["-c", readDogQuotaUsageScript(profiles)], {
      encoding: "utf8",
      env: { ...nodeEnv, PATH: `${bin}:${nodeEnv.PATH ?? ""}` },
    });
    const parsedQg = parseDogQuotaUsage(qgOut);
    expect(parsedQg.find((row) => row.dog === "dog-a")).toEqual({ dog: "dog-a", usedBytes: 104857600, limitBytes: 1610612736, source: "qgroup" });
    expect(parsedQg.find((row) => row.dog === "dog-b")).toEqual({ dog: "dog-b", usedBytes: 52428800, limitBytes: null, source: "qgroup" });
    expect(parsedQg.find((row) => row.dog === "dog-regular")).toMatchObject({ dog: "dog-regular", limitBytes: null, source: "du" });
    expect(parseDogQuotaUsage("bad line\n../evil\t10\tnone\tdu\ndog-ok\t2048\t4096\tqgroup\n")).toEqual([
      { dog: "dog-ok", usedBytes: 2048, limitBytes: 4096, source: "qgroup" },
    ]);
  });
});

describe("weight-aware shard placement and configurable BOX_INSTANCE", () => {
  it("spreads new dogs across shards by byte weight while preserving legacy behavior when weights are absent", () => {
    const GiB = 1024 ** 3;
    const now = 100 * 24 * 60 * 60_000;
    const weighted: Placement = {
      dogs: { heavy: 0, light: 1 },
      used: { heavy: now - 1000, light: now - 1000 },
      weights: { heavy: 5 * GiB, light: 200 * 1024 ** 2 },
    };
    const next = placeIn(weighted, "new-dog", 30, now, { weightBytes: 500 * 1024 ** 2 });
    expect(next.shard).toBe(1);
    expect(next.placement.weights?.["new-dog"]).toBe(500 * 1024 ** 2);

    const fullShard: Placement = {
      dogs: { giant: 0 },
      used: { giant: now - 1000 },
      weights: { giant: SHARD_WEIGHT_TARGET_BYTES - 100 * 1024 ** 2 },
    };
    const spilled = placeIn(fullShard, "second", 30, now, { weightBytes: 500 * 1024 ** 2 });
    expect(spilled.shard).toBe(1);

    const quietHeavy: Placement = {
      dogs: { oldGiant: 0, activeLight: 1 },
      used: { oldGiant: now - 20 * 24 * 60 * 60_000, activeLight: now - 1000 },
      weights: { oldGiant: 9 * GiB, activeLight: 1 * GiB },
    };
    expect(placeIn(quietHeavy, "fresh", 30, now).shard).toBe(0);

    const touched = placeIn(weighted, "heavy", 30, now + 2 * 60 * 60_000);
    expect(touched.shard).toBe(0);
    expect(touched.changed).toBe(true);
    expect(touched.placement.weights).toEqual(weighted.weights);
  });

  it("resolves BOX_INSTANCE from env override with safe fallback to standard-4", async () => {
    expect(boxInstance()).toBe(BOX_INSTANCE);
    expect(boxInstance({ BOX_INSTANCE: "" })).toBe("standard-4");
    expect(boxInstance({ BOX_INSTANCE: "standard-3" })).toBe("standard-3");
    expect(boxInstance({ BOX_INSTANCE: "lean-20g" })).toEqual({ vcpu: 2, memoryMib: 4096, diskMb: 20000 });
    expect(boxInstance({ BOX_INSTANCE: "micro" })).toEqual({ vcpu: 1, memoryMib: 2048, diskMb: 12000 });
    expect(boxInstance({ BOX_INSTANCE: '{"vcpu":2,"memoryMib":6144,"diskMb":20000}' })).toEqual({ vcpu: 2, memoryMib: 6144, diskMb: 20000 });
    expect(boxInstanceKey("standard-4")).toBe("standard-4");
    expect(boxInstanceKey({ vcpu: 2, memoryMib: 4096, diskMb: 20000 })).toBe("custom:2:4096:20000");

    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      expect(boxInstance({ BOX_INSTANCE: "invalid-size" })).toBe("standard-4");
      expect(boxInstance({ BOX_INSTANCE: '{"vcpu":99,"memoryMib":4096,"diskMb":20000}' })).toBe("standard-4");
    } finally {
      warn.mockRestore();
    }

    const container = new FakeContainer();
    container.agent = {
      fetch: async (input: string) => {
        const path = new URL(input).pathname;
        if (path === "/status") return Response.json({ box: { uptimeMs: 1, maxDesktops: 6, idleMs: 1, memory: null }, desktops: [] });
        if (path === "/profiles") return Response.json({ profiles: [] });
        return Response.json({}, { status: 404 });
      },
    };
    const env = {
      BOX: loneBoxes,
      BOX_INSTANCE: "lean-20g",
      BOX_DOG_QUOTA_BYTES: "0",
      BOX_STATE: { get: async () => null, head: async () => null, put: async () => undefined },
    } as unknown as Env;
    const box = new PersonalBox(fakeState({ alarm: null, fire: async () => undefined }, container), env);
    await box.ensure("person-1");
    expect((container.starts[0] as { instance: unknown }).instance).toEqual({ vcpu: 2, memoryMib: 4096, diskMb: 20000 });
    await box.machineExec("person-1", "dog-q", { command: "true", timeoutMs: 5_000 });
    const homeExec = container.execs.find((entry) => entry.cmd[0] === "/bin/bash" && (entry.cmd[2] ?? "").includes("btrfs subvolume create"));
    expect(homeExec?.cmd[2]).toContain("btrfs qgroup limit none");
  });
});
