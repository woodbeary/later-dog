import { afterEach, describe, expect, it } from "vitest";
import { CACHE_PACK_EXCLUDES, readReclaim, reclaimSpaceArgv, reclaimSpaceScript, reclaimedSpaceLine, reclaimedTotal } from "../src/box-space";

const childProcessModule = "node:child_process";
const fsModule = "node:fs";
const osModule = "node:os";
const pathModule = "node:path";
const { execFileSync } = await import(childProcessModule);
const { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } = await import(fsModule);
const { tmpdir } = await import(osModule);
const { join } = await import(pathModule);

const roots: string[] = [];

function sandbox() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "laterdog-box-space-")));
  roots.push(root);
  const profiles = join(root, "profiles");
  const places = join(root, "places");
  const aptCache = join(root, "apt");
  const systemTmp = join(root, "sys-tmp");
  const varTmp = join(root, "var-tmp");
  mkdirSync(profiles, { recursive: true });
  mkdirSync(places, { recursive: true });
  mkdirSync(aptCache, { recursive: true });
  mkdirSync(systemTmp, { recursive: true });
  mkdirSync(varTmp, { recursive: true });
  return { root, profiles, places, aptCache, systemTmp, varTmp };
}

function writeAged(file: string, content: string | Uint8Array, ageSeconds: number): void {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, content);
  const stamp = new Date(Date.now() - ageSeconds * 1000);
  utimesSync(file, stamp, stamp);
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("reclaiming space on a shared cloud computer", () => {
  it("clears disposable caches and stale dog temp files while keeping user files, browser logins, active installs and symlink targets untouched", () => {
    const { root, profiles, places, aptCache } = sandbox();
    const dogHome = join(profiles, "dog-a", "home");
    const keptCode = join(dogHome, "app", "index.ts");
    const keptPkg = join(dogHome, "app", "node_modules", "pkg", "index.js");
    const keptNextBuild = join(dogHome, "app", ".next", "BUILD_ID");
    const keptCookies = join(profiles, "dog-a", "chromium", "Default", "Network", "Cookies");
    const keptCargoConfig = join(dogHome, ".cargo", "config.toml");
    const keptOutside = join(root, "outside-secret.txt");
    const freshCache = join(dogHome, ".npm", "_cacache", "fresh-blob");
    const stalePnpmStore = join(dogHome, ".local", "share", "pnpm", "store", "v10", "files", "blob");
    const staleNpmCache = join(dogHome, ".npm", "_cacache", "old-blob");
    const staleCargoCache = join(dogHome, ".cargo", "registry", "cache", "crate.crate");
    const staleRustupDl = join(dogHome, ".rustup", "downloads", "rust.tar.xz");
    const staleNextCache = join(dogHome, "app", ".next", "cache", "webpack", "pack");
    const staleNmCache = join(dogHome, "app", "node_modules", ".cache", "babel", "data");
    const staleBrowserCache = join(profiles, "dog-a", "chromium", "Default", "Code Cache", "js", "entry");
    const staleServiceWorkerCache = join(profiles, "dog-a", "chromium", "Default", "Service Worker", "CacheStorage", "obj");
    const staleDeb = join(aptCache, "pkg_1.0.deb");
    const staleDogTmp = join(places, "dog-a", "tmp", "old.tmp");
    const freshDogTmp = join(places, "dog-a", "tmp", "live.tmp");
    const ghostDogTmp = join(places, "dog-gone", "tmp", "leftover.tmp");
    const ghostDogData = join(places, "dog-gone", "data", "reflow", "README.md");
    const incomingCache = join(profiles, ".incoming-dog-b", "home", ".npm", "_cacache", "unpacking");

    writeAged(keptCode, "export const ok = true;\n", 7200);
    writeAged(keptPkg, "module.exports = 1;\n", 7200);
    writeAged(keptNextBuild, "build-123\n", 7200);
    writeAged(keptCookies, "sqlite-cookies", 7200);
    writeAged(keptCargoConfig, "[net]\n", 7200);
    writeAged(keptOutside, "never-delete-via-symlink", 7200);
    writeAged(freshCache, "in-flight-install", 5);
    writeAged(stalePnpmStore, new Uint8Array(65_536).fill(1), 7200);
    writeAged(staleNpmCache, new Uint8Array(32_768).fill(2), 7200);
    writeAged(staleCargoCache, new Uint8Array(16_384).fill(3), 7200);
    writeAged(staleRustupDl, new Uint8Array(16_384).fill(4), 7200);
    writeAged(staleNextCache, new Uint8Array(16_384).fill(5), 7200);
    writeAged(staleNmCache, new Uint8Array(8_192).fill(6), 7200);
    writeAged(staleBrowserCache, new Uint8Array(8_192).fill(7), 7200);
    writeAged(staleServiceWorkerCache, new Uint8Array(4_096).fill(8), 7200);
    writeAged(staleDeb, new Uint8Array(12_288).fill(9), 7200);
    writeAged(staleDogTmp, new Uint8Array(10_240).fill(10), 7200);
    writeAged(freshDogTmp, "active-temp", 60);
    writeAged(ghostDogTmp, new Uint8Array(10_240).fill(11), 300);
    writeAged(ghostDogData, "synced-checkout-kept", 7200);
    writeAged(incomingCache, "restoring", 7200);

    mkdirSync(join(dogHome, ".cache"), { recursive: true });
    symlinkSync(keptOutside, join(dogHome, ".cache", "pip"));

    const argv = reclaimSpaceArgv({ profiles, places, aptCache, dedupBudgetS: 5, freshSkipS: 60, tmpMaxAgeS: 3600 });
    expect(argv[0]).toBe("python3");
    expect(argv[1]).toBe("-I");
    expect(argv[2]).toBe("-c");
    expect(reclaimSpaceScript({ profiles, places, aptCache })).not.toContain("<<'");
    const out = execFileSync(argv[0]!, argv.slice(1), { encoding: "utf8" });
    const report = readReclaim(out);

    expect(existsSync(keptCode)).toBe(true);
    expect(existsSync(keptPkg)).toBe(true);
    expect(existsSync(keptNextBuild)).toBe(true);
    expect(existsSync(keptCookies)).toBe(true);
    expect(existsSync(keptCargoConfig)).toBe(true);
    expect(existsSync(keptOutside)).toBe(true);
    expect(readFileSync(keptOutside, "utf8")).toBe("never-delete-via-symlink");
    expect(existsSync(freshCache)).toBe(true);
    expect(existsSync(freshDogTmp)).toBe(true);
    expect(existsSync(ghostDogData)).toBe(true);
    expect(existsSync(incomingCache)).toBe(true);

    expect(existsSync(stalePnpmStore)).toBe(false);
    expect(existsSync(staleNpmCache)).toBe(false);
    expect(existsSync(staleCargoCache)).toBe(false);
    expect(existsSync(staleRustupDl)).toBe(false);
    expect(existsSync(staleNextCache)).toBe(false);
    expect(existsSync(staleNmCache)).toBe(false);
    expect(existsSync(staleBrowserCache)).toBe(false);
    expect(existsSync(staleServiceWorkerCache)).toBe(false);
    expect(existsSync(staleDeb)).toBe(false);
    expect(existsSync(staleDogTmp)).toBe(false);
    expect(existsSync(ghostDogTmp)).toBe(false);

    expect(report.cachesBytes).toBe(65_536 + 32_768 + 16_384 + 16_384 + 16_384 + 8_192 + 8_192 + 4_096 + 12_288);
    expect(report.tmpBytes).toBe(10_240 + 10_240);
    expect(report.totalBytes).toBeGreaterThan(0);
    expect(reclaimedTotal(report)).toBeGreaterThanOrEqual(report.cachesBytes + report.tmpBytes);
  });

  it("can run deduplication alone without touching caches or temp files", () => {
    const { profiles, places, aptCache } = sandbox();
    const staleNpm = join(profiles, "dog-a", "home", ".npm", "_cacache", "old");
    const staleTmp = join(places, "dog-a", "tmp", "old");
    writeAged(staleNpm, "kept-when-caches-off", 7200);
    writeAged(staleTmp, "kept-when-tmp-off", 7200);

    const script = reclaimSpaceScript({ profiles, places, aptCache, cleanCaches: false, cleanTmp: false, dedupBudgetS: 0 });
    const out = execFileSync("bash", ["-c", script], { encoding: "utf8" });
    const report = readReclaim(out);

    expect(existsSync(staleNpm)).toBe(true);
    expect(existsSync(staleTmp)).toBe(true);
    expect(report).toMatchObject({ cachesBytes: 0, tmpBytes: 0, dedupBytes: 0, dedupFiles: 0, dedupStatus: "skipped" });
  });

  it("refuses unsafe paths before generating a shell script", () => {
    expect(() => reclaimSpaceScript({ profiles: "/home/dog/box'; rm -rf /" })).toThrow();
    expect(() => reclaimSpaceScript({ places: "../etc" })).toThrow();
    expect(() => reclaimSpaceScript({ aptCache: "/var/../tmp" })).toThrow();
  });

  it("parses metrics and formats clear room-reclaimed log lines", () => {
    const parsed = readReclaim([
      "caches_bytes=1610612736",
      "tmp_bytes=536870912",
      "dedup_bytes=4294967296",
      "dedup_files=142",
      "dedup_status=ok",
      "used_before=17609365913",
      "used_after=11166914969",
      "total_bytes=19971597926",
    ].join("\n"));
    expect(parsed).toEqual({
      cachesBytes: 1_610_612_736,
      tmpBytes: 536_870_912,
      dedupBytes: 4_294_967_296,
      dedupFiles: 142,
      dedupStatus: "ok",
      usedBefore: 17_609_365_913,
      usedAfter: 11_166_914_969,
      totalBytes: 19_971_597_926,
    });
    expect(reclaimedSpaceLine(parsed)).toBe(
      "laterdog computers: [box] made room: cleared 2.0 GB of caches and temp files and deduplicated 4.0 GB across 142 files; the box's disk now holds 10.4 of 18.6 GB",
    );
    expect(readReclaim("")).toEqual({ cachesBytes: 0, tmpBytes: 0, dedupBytes: 0, dedupFiles: 0, dedupStatus: "unknown" });
    expect(reclaimedSpaceLine({ cachesBytes: 0, tmpBytes: 0, dedupBytes: 100 * 1024 * 1024, dedupFiles: 1, dedupStatus: "budget" })).toBe(
      "laterdog computers: [box] made room: deduplicated 100 MB across 1 file (dedup hit time budget)",
    );
    expect(CACHE_PACK_EXCLUDES).toContain("home/.local/share/pnpm/store");
    expect(CACHE_PACK_EXCLUDES).toContain("home/.cache/wrangler");
    expect(CACHE_PACK_EXCLUDES).toContain("home/.wrangler/tmp");
    expect(CACHE_PACK_EXCLUDES).toContain("home/.npm/_npx");
    expect(CACHE_PACK_EXCLUDES).toContain("home/.pnpm-state");
    expect(CACHE_PACK_EXCLUDES).toContain("home/.cache/esbuild");
    expect(CACHE_PACK_EXCLUDES).toContain("home/.cache/swc");
    expect(CACHE_PACK_EXCLUDES).toContain(".next/cache");
  });

  it("clears wrangler, npx, pnpm-state, esbuild, swc caches and stale /tmp + /var/tmp entries while skipping system runtime files, sockets/FIFOs and laterdog locks", () => {
    const { root, profiles, places, aptCache, systemTmp, varTmp } = sandbox();
    const dogHome = join(profiles, "dog-a", "home");
    const staleWranglerCache = join(dogHome, ".cache", "wrangler", "blob");
    const staleWranglerTmp = join(dogHome, ".wrangler", "tmp", "bundle.js");
    const staleProjectWranglerTmp = join(dogHome, "app", ".wrangler", "tmp", "worker.js");
    const keptProjectWranglerState = join(dogHome, "app", ".wrangler", "state", "d1.sqlite");
    const staleNpx = join(dogHome, ".npm", "_npx", "abc", "index.js");
    const stalePnpmState = join(dogHome, ".pnpm-state", "state.json");
    const staleEsbuild = join(dogHome, ".cache", "esbuild", "bin");
    const staleSwc = join(dogHome, ".cache", "swc", "core");
    const staleSysFile = join(systemTmp, "wrangler-install-stale.tgz");
    const staleSysDirFile = join(systemTmp, "npm-1234", "sub", "pack.tgz");
    const freshSysFile = join(systemTmp, "active-build.tmp");
    const staleVarTmpFile = join(varTmp, "old-dump.bin");
    const protectedX11 = join(systemTmp, ".X11-unix", "X0");
    const protectedIce = join(systemTmp, ".ICE-unix", "123");
    const protectedXim = join(systemTmp, ".XIM-unix", "1");
    const protectedFont = join(systemTmp, ".font-unix", "fs");
    const protectedDbus = join(systemTmp, "dbus-session-123");
    const protectedLaterdog = join(varTmp, "laterdog-box-save", "dog-a", "pack.sh");
    const protectedLaterdogLock = join(systemTmp, "laterdog-agent.lock");
    const keptOutside = join(root, "kept-outside.txt");
    const sysSymlink = join(systemTmp, "stale-link");
    const sysFifo = join(systemTmp, "stale-pipe");

    writeAged(staleWranglerCache, new Uint8Array(4096).fill(1), 120);
    writeAged(staleWranglerTmp, new Uint8Array(4096).fill(2), 120);
    writeAged(staleProjectWranglerTmp, new Uint8Array(4096).fill(3), 120);
    writeAged(keptProjectWranglerState, "keep-state", 7200);
    writeAged(staleNpx, new Uint8Array(4096).fill(4), 120);
    writeAged(stalePnpmState, new Uint8Array(4096).fill(5), 120);
    writeAged(staleEsbuild, new Uint8Array(4096).fill(6), 120);
    writeAged(staleSwc, new Uint8Array(4096).fill(7), 120);
    writeAged(staleSysFile, new Uint8Array(8192).fill(8), 600);
    writeAged(staleSysDirFile, new Uint8Array(8192).fill(9), 600);
    const oldStamp = new Date(Date.now() - 600 * 1000);
    utimesSync(join(systemTmp, "npm-1234"), oldStamp, oldStamp);
    writeAged(freshSysFile, "still-running", 30);
    writeAged(staleVarTmpFile, new Uint8Array(8192).fill(10), 600);
    writeAged(protectedX11, "x11", 7200);
    writeAged(protectedIce, "ice", 7200);
    writeAged(protectedXim, "xim", 7200);
    writeAged(protectedFont, "font", 7200);
    writeAged(protectedDbus, "dbus", 7200);
    writeAged(protectedLaterdog, "pack", 7200);
    writeAged(protectedLaterdogLock, "lock", 7200);
    writeAged(keptOutside, "never-unlink", 7200);
    symlinkSync(keptOutside, sysSymlink);
    execFileSync("mkfifo", [sysFifo]);
    utimesSync(sysFifo, oldStamp, oldStamp);

    const argv = reclaimSpaceArgv({
      profiles,
      places,
      aptCache,
      systemTmp,
      varTmp,
      cleanSystemTmp: true,
      dedupBudgetS: 0,
      freshSkipS: 10,
      tmpMaxAgeS: 300,
    });
    const out = execFileSync(argv[0]!, argv.slice(1), { encoding: "utf8" });
    const report = readReclaim(out);

    expect(existsSync(staleWranglerCache)).toBe(false);
    expect(existsSync(staleWranglerTmp)).toBe(false);
    expect(existsSync(staleProjectWranglerTmp)).toBe(false);
    expect(existsSync(staleNpx)).toBe(false);
    expect(existsSync(stalePnpmState)).toBe(false);
    expect(existsSync(staleEsbuild)).toBe(false);
    expect(existsSync(staleSwc)).toBe(false);
    expect(existsSync(staleSysFile)).toBe(false);
    expect(existsSync(join(systemTmp, "npm-1234"))).toBe(false);
    expect(existsSync(staleVarTmpFile)).toBe(false);

    expect(existsSync(keptProjectWranglerState)).toBe(true);
    expect(existsSync(freshSysFile)).toBe(true);
    expect(existsSync(protectedX11)).toBe(true);
    expect(existsSync(protectedIce)).toBe(true);
    expect(existsSync(protectedXim)).toBe(true);
    expect(existsSync(protectedFont)).toBe(true);
    expect(existsSync(protectedDbus)).toBe(true);
    expect(existsSync(protectedLaterdog)).toBe(true);
    expect(existsSync(protectedLaterdogLock)).toBe(true);
    expect(existsSync(keptOutside)).toBe(true);
    expect(existsSync(sysSymlink)).toBe(true);
    expect(existsSync(sysFifo)).toBe(true);

    expect(report.cachesBytes).toBe(7 * 4096);
    expect(report.tmpBytes).toBe(3 * 8192);
  });
});
