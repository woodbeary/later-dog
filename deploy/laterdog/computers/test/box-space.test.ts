import { afterEach, describe, expect, it } from "vitest";
import { CACHE_PACK_EXCLUDES, readReclaim, reclaimSpaceArgv, reclaimSpaceScript, reclaimedSpaceLine, reclaimedTotal } from "../src/box-space";

const childProcessModule = "node:child_process";
const cryptoModule = "node:crypto";
const fsModule = "node:fs";
const osModule = "node:os";
const pathModule = "node:path";
const { execFileSync, spawn } = await import(childProcessModule);
const { createHash } = await import(cryptoModule);
const { existsSync, lstatSync, lutimesSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } = await import(fsModule);
const { tmpdir } = await import(osModule);
const { join } = await import(pathModule);

const roots: string[] = [];

function sandbox() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "laterdog-box-space-")));
  roots.push(root);
  const profiles = join(root, "profiles");
  const places = join(root, "places");
  const locks = join(root, "locks");
  const aptCache = join(root, "apt");
  const systemTmp = join(root, "sys-tmp");
  const varTmp = join(root, "var-tmp");
  mkdirSync(profiles, { recursive: true });
  mkdirSync(places, { recursive: true });
  mkdirSync(locks, { recursive: true });
  mkdirSync(aptCache, { recursive: true });
  mkdirSync(systemTmp, { recursive: true });
  mkdirSync(varTmp, { recursive: true });
  return { root, profiles, places, locks, aptCache, systemTmp, varTmp };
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
    const { root, profiles, places, locks, aptCache } = sandbox();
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

    const argv = reclaimSpaceArgv({ profiles, places, locks, aptCache, dedupBudgetS: 5, freshSkipS: 60, tmpMaxAgeS: 3600 });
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

  it("reclaims orphaned rested-dog leak directories safely when WorkFolders match checked.json while protecting active, incoming, leaving, fresh, dirty, skipDogs, locked and unverified places", async () => {
    const { profiles, places, locks, aptCache } = sandbox();
    const stamp = (p: string) => {
      const s = lstatSync(p, { bigint: true });
      return [s.dev, s.ino, s.size, s.mode, s.mtimeNs, s.ctimeNs].join(":");
    };
    const ageTree = (root: string, ageSeconds: number) => {
      const when = new Date(Date.now() - ageSeconds * 1000);
      const walk = (at: string): void => {
        const st = lstatSync(at);
        if (st.isSymbolicLink()) { lutimesSync(at, when, when); return; }
        if (st.isDirectory()) for (const child of readdirSync(at) as string[]) walk(join(at, child));
        utimesSync(at, when, when);
      };
      walk(root);
    };
    const registerChecked = (placeDir: string, logicalPath: string, opts: { aliases?: Array<{ name: string; target: string }>; rebuilding?: boolean; release?: boolean } = {}) => {
      const rel = logicalPath.replace(/^\/data\//, "");
      const hostPath = join(placeDir, "data", rel);
      const hash = createHash("sha256").update(logicalPath, "utf8").digest("hex");
      const wfDir = join(placeDir, "engine-upper", "work-folders", hash);
      mkdirSync(wfDir, { recursive: true });
      const uri = `https://home.example/api/work-folders/v1/dog/${hash}`;
      const guest = "cmp_rested";
      writeFileSync(join(wfDir, "grant.json"), JSON.stringify({ path: logicalPath, grant: { baseUrl: uri, guestId: guest }, ...(opts.aliases ? { aliases: opts.aliases } : {}) }));
      const aliasNames = new Set((opts.aliases ?? []).map((a) => a.name));
      const files: Array<{ entry: { path: string; kind: string }; stamp: string }> = [];
      const walk = (dir: string, prefix: string): void => {
        for (const name of (readdirSync(dir) as string[]).sort()) {
          if (!prefix && aliasNames.has(name)) continue;
          const full = join(dir, name);
          const childRel = prefix ? `${prefix}/${name}` : name;
          const s = lstatSync(full, { bigint: true });
          files.push({ entry: { path: childRel, kind: s.isDirectory() ? "dir" : s.isSymbolicLink() ? "link" : "file" }, stamp: stamp(full) });
          if (s.isDirectory()) walk(full, childRel);
        }
      };
      walk(hostPath, "");
      const rootSt = lstatSync(hostPath, { bigint: true });
      writeFileSync(join(wfDir, "checked.json"), JSON.stringify({ version: 1, uri, guest, rootId: `${rootSt.dev}:${rootSt.ino}`, files }));
      if (opts.rebuilding) writeFileSync(join(wfDir, "rebuilding.json"), "{}");
      if (opts.release) writeFileSync(join(wfDir, "release.json"), "{}");
      return wfDir;
    };

    const restedPlace = join(places, "dog-rested");
    writeAged(join(restedPlace, "data", "reflow", "lib.rs"), new Uint8Array(64 * 1024).fill(1), 7200);
    writeAged(join(restedPlace, "data", ".laterdog", "workspaces", "dog-rested", "MEMORY.md"), new Uint8Array(16 * 1024).fill(2), 7200);
    writeAged(join(restedPlace, "data", ".laterdog-owned-work", "visible", "note.txt"), new Uint8Array(4 * 1024).fill(3), 7200);
    symlinkSync("../../reflow", join(restedPlace, "data", ".laterdog-owned-work", "visible", "reflow"));
    writeAged(join(restedPlace, "data", ".laterdog", "providers", "codex", "rollout.jsonl"), new Uint8Array(24 * 1024).fill(4), 7200);
    writeAged(join(restedPlace, "engine-upper", "state", "thread-1.json"), "[]", 3600);
    writeAged(join(restedPlace, "data", ".laterdog", "attachments", "doc.pdf"), new Uint8Array(12 * 1024).fill(5), 7200);
    writeAged(join(restedPlace, "data", ".laterdog", "engine-launch", "r1", "settings.json"), new Uint8Array(2 * 1024).fill(6), 7200);
    writeAged(join(restedPlace, "engine-upper", "cli", "claude", "cli.js"), new Uint8Array(32 * 1024).fill(7), 7200);
    mkdirSync(join(restedPlace, "engine-work", "work"), { recursive: true });
    ageTree(restedPlace, 7200);
    registerChecked(restedPlace, "/data/reflow");
    registerChecked(restedPlace, "/data/.laterdog/workspaces/dog-rested");
    registerChecked(restedPlace, "/data/.laterdog-owned-work/visible", { aliases: [{ name: "reflow", target: "/data/reflow" }] });
    ageTree(join(restedPlace, "engine-upper"), 7200);
    const receiptStamp = new Date(Date.now() - 3600 * 1000);
    utimesSync(join(restedPlace, "engine-upper", "state", "thread-1.json"), receiptStamp, receiptStamp);
    utimesSync(restedPlace, new Date(Date.now() - 7200 * 1000), new Date(Date.now() - 7200 * 1000));

    const dirtyPlace = join(places, "dog-dirty");
    writeAged(join(dirtyPlace, "data", "reflow", "app.ts"), "original", 7200);
    writeAged(join(dirtyPlace, "engine-upper", "cli", "claude.js"), new Uint8Array(8 * 1024).fill(8), 7200);
    ageTree(dirtyPlace, 7200);
    const dirtyWf = registerChecked(dirtyPlace, "/data/reflow");
    writeAged(join(dirtyPlace, "data", "reflow", "app.ts"), "edited-uncommitted", 7200);
    ageTree(dirtyPlace, 7200);

    const rebuildingPlace = join(places, "dog-rebuilding");
    writeAged(join(rebuildingPlace, "data", "reflow", "partial.ts"), "hydrating", 7200);
    ageTree(rebuildingPlace, 7200);
    registerChecked(rebuildingPlace, "/data/reflow", { rebuilding: true });
    ageTree(rebuildingPlace, 7200);

    const activePlace = join(places, "dog-active");
    mkdirSync(join(profiles, "dog-active", "home"), { recursive: true });
    writeAged(join(activePlace, "data", "reflow", "live.ts"), "active-dog", 7200);
    ageTree(activePlace, 7200);
    registerChecked(activePlace, "/data/reflow");
    ageTree(activePlace, 7200);

    const incomingPlace = join(places, "dog-incoming");
    mkdirSync(join(profiles, ".incoming-dog-incoming"), { recursive: true });
    writeAged(join(incomingPlace, "data", "reflow", "in.ts"), "restoring-dog", 7200);
    ageTree(incomingPlace, 7200);
    registerChecked(incomingPlace, "/data/reflow");
    ageTree(incomingPlace, 7200);

    const leavingPlace = join(places, "dog-leaving");
    mkdirSync(join(profiles, ".leaving-dog-leaving"), { recursive: true });
    writeAged(join(leavingPlace, "data", "reflow", "out.ts"), "resting-dog", 7200);
    ageTree(leavingPlace, 7200);
    registerChecked(leavingPlace, "/data/reflow");
    ageTree(leavingPlace, 7200);

    const freshPlace = join(places, "dog-fresh");
    writeAged(join(freshPlace, "data", "reflow", "new.ts"), "fresh-write", 5);
    registerChecked(freshPlace, "/data/reflow");

    const skippedPlace = join(places, "dog-skipped");
    writeAged(join(skippedPlace, "data", "reflow", "waking.ts"), "waking-dog", 7200);
    ageTree(skippedPlace, 7200);
    registerChecked(skippedPlace, "/data/reflow");
    ageTree(skippedPlace, 7200);

    const lockedPlace = join(places, "dog-locked");
    writeAged(join(lockedPlace, "data", "reflow", "busy.ts"), "locked-dog", 7200);
    ageTree(lockedPlace, 7200);
    registerChecked(lockedPlace, "/data/reflow");
    ageTree(lockedPlace, 7200);

    const lockHolder = spawn("python3", ["-I", "-c", "import fcntl, os, sys, time; fd = os.open(sys.argv[1], os.O_CREAT | os.O_RDWR, 0o600); fcntl.flock(fd, fcntl.LOCK_EX); print('locked', flush=True); time.sleep(30)", join(locks, "dog-locked.lock")], { stdio: ["ignore", "pipe", "ignore"] });
    try {
      await new Promise<void>((resolve, reject) => {
        lockHolder.stdout.once("data", () => resolve());
        lockHolder.once("error", reject);
      });
      const argv = reclaimSpaceArgv({ profiles, places, locks, aptCache, skipDogs: ["dog-skipped"], dedupBudgetS: 0, freshSkipS: 60, tmpMaxAgeS: 3600 });
      const out = execFileSync(argv[0]!, argv.slice(1), { encoding: "utf8" });
      const report = readReclaim(out);

      expect(existsSync(join(restedPlace, "data", "reflow"))).toBe(false);
      expect(existsSync(join(restedPlace, "data", ".laterdog"))).toBe(false);
      expect(existsSync(join(restedPlace, "data", ".laterdog-owned-work"))).toBe(false);
      expect(existsSync(join(restedPlace, "engine-upper"))).toBe(false);
      expect(existsSync(join(restedPlace, "engine-work"))).toBe(false);

      expect(existsSync(join(dirtyPlace, "data", "reflow", "app.ts"))).toBe(true);
      expect(existsSync(join(dirtyWf, "grant.json"))).toBe(true);
      expect(existsSync(join(dirtyPlace, "engine-upper", "cli"))).toBe(false);

      expect(existsSync(join(rebuildingPlace, "data", "reflow", "partial.ts"))).toBe(true);
      expect(existsSync(join(activePlace, "data", "reflow", "live.ts"))).toBe(true);
      expect(existsSync(join(incomingPlace, "data", "reflow", "in.ts"))).toBe(true);
      expect(existsSync(join(leavingPlace, "data", "reflow", "out.ts"))).toBe(true);
      expect(existsSync(join(freshPlace, "data", "reflow", "new.ts"))).toBe(true);
      expect(existsSync(join(skippedPlace, "data", "reflow", "waking.ts"))).toBe(true);
      expect(existsSync(join(lockedPlace, "data", "reflow", "busy.ts"))).toBe(true);

      expect(report.restedBytes).toBeGreaterThanOrEqual((64 + 16 + 4 + 24 + 12 + 2 + 32 + 8) * 1024);
      expect(reclaimedTotal(report)).toBeGreaterThanOrEqual(report.restedBytes!);
    } finally {
      lockHolder.kill("SIGKILL");
    }
    expect(reclaimedSpaceLine({ cachesBytes: 1024 ** 3, tmpBytes: 0, restedBytes: 2 * 1024 ** 3, dedupBytes: 1024 ** 3, dedupFiles: 2, dedupStatus: "ok" })).toBe(
      "laterdog computers: [box] made room: cleared 1.0 GB of caches and temp files, reclaimed 2.0 GB from rested dogs and deduplicated 1.0 GB across 2 files",
    );
  });

  it("cleans Rust incremental/doc, Vite and Python cache directories while honoring .laterdog-keep and scanning engine-upper for dedup", () => {
    const { profiles, places, aptCache } = sandbox();
    const dogHome = join(profiles, "dog-a", "home");
    const staleRustInc = join(dogHome, "crate", "target", "debug", "incremental", "dep.o");
    const staleRustRelInc = join(dogHome, "crate", "target", "release", "incremental", "dep.o");
    const staleRustDoc = join(dogHome, "crate", "target", "doc", "index.html");
    const keptRustBin = join(dogHome, "crate", "target", "release", "app");
    const staleVite = join(dogHome, "web", "node_modules", ".vite", "deps.js");
    const stalePycache = join(dogHome, "py", "pkg", "__pycache__", "mod.pyc");
    const staleRuff = join(dogHome, "py", ".ruff_cache", "entry");
    const keptOptOutCache = join(dogHome, "kept-proj", "target", "debug", "incremental", "saved.o");
    const optOutMarker = join(dogHome, "kept-proj", ".laterdog-keep");

    writeAged(staleRustInc, new Uint8Array(8192).fill(1), 7200);
    writeAged(staleRustRelInc, new Uint8Array(8192).fill(2), 7200);
    writeAged(staleRustDoc, new Uint8Array(4096).fill(3), 7200);
    writeAged(keptRustBin, "compiled-binary", 7200);
    writeAged(staleVite, new Uint8Array(4096).fill(4), 7200);
    writeAged(stalePycache, new Uint8Array(4096).fill(5), 7200);
    writeAged(staleRuff, new Uint8Array(4096).fill(6), 7200);
    writeAged(keptOptOutCache, new Uint8Array(4096).fill(7), 7200);
    writeAged(optOutMarker, "", 7200);

    const argv = reclaimSpaceArgv({ profiles, places, aptCache, dedupBudgetS: 0, freshSkipS: 60 });
    expect(argv[3]).toContain("DEDUP_UPPER_SUBDIRS");
    const out = execFileSync(argv[0]!, argv.slice(1), { encoding: "utf8" });
    const report = readReclaim(out);

    expect(existsSync(staleRustInc)).toBe(false);
    expect(existsSync(staleRustRelInc)).toBe(false);
    expect(existsSync(staleRustDoc)).toBe(false);
    expect(existsSync(staleVite)).toBe(false);
    expect(existsSync(stalePycache)).toBe(false);
    expect(existsSync(staleRuff)).toBe(false);
    expect(existsSync(keptRustBin)).toBe(true);
    expect(existsSync(keptOptOutCache)).toBe(true);
    expect(report.cachesBytes).toBe(8192 + 8192 + 4096 + 4096 + 4096 + 4096);
  });
});
