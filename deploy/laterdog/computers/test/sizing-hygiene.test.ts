import { afterEach, describe, expect, it, vi } from "vitest";
import { sha256Hex } from "../src/auth";
import { PACK_EXCLUDE_PATTERNS } from "../src/box-disposable";
import {
  CARRY_EXCLUDE_PATTERNS,
  PACK_SCRIPT,
  PRE_SLEEP_TRIM_PRESSURE_PERCENT,
  PRE_SLEEP_TRIM_SCRIPT,
  PRE_SLEEP_TRIM_TIMEOUT_MS,
  UNPACK_SCRIPT,
  carryPackScript,
  formatPreSleepTrimLine,
  parsePreSleepTrim,
  preSleepTrimScript,
} from "../src/carry";
import { MAINTENANCE_SCRIPT, builderName } from "../src/environments";
import { MINUTE } from "../src/idle";
import { SIZES } from "../src/inputs";
import { QUIT_BROWSER_SCRIPT } from "../src/quit-browser";
import { FAKE_IMAGE, OWNER_KEY, type World, apiRequest, body, fakeImages, world } from "./fakes";

const childProcessModule = "node:child_process";
const fsModule = "node:fs";
const osModule = "node:os";
const pathModule = "node:path";
const { execFileSync } = await import(childProcessModule);
const { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } = await import(fsModule);
const { tmpdir } = await import(osModule);
const { join } = await import(pathModule);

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

const roots: string[] = [];

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  roots.push(dir);
  return dir;
}

function writeAged(file: string, content: string | Uint8Array, ageSeconds: number): void {
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, content);
  const stamp = new Date(Date.now() - ageSeconds * 1000);
  utimesSync(file, stamp, stamp);
}

afterEach(() => {
  fakeImages.desktop = FAKE_IMAGE;
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const isPack = (cmd: string[]) => cmd.includes(PACK_SCRIPT);
const isUnpack = (cmd: string[]) => cmd.includes(UNPACK_SCRIPT);
const isTrim = (cmd: string[]) => cmd.includes(PRE_SLEEP_TRIM_SCRIPT);
const isQuit = (cmd: string[]) => cmd.includes(QUIT_BROWSER_SCRIPT);
const isMaintenance = (cmd: string[]) => cmd.at(-1) === MAINTENANCE_SCRIPT;
const lines = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls.map((call) => String(call[0]));

async function read(w: World, id: string) {
  return (await body(await w.fetch(apiRequest("GET", `/v1/computers/${id}`, OWNER_KEY)))).computer;
}

describe("custom container instance sizing on DogComputer", () => {
  it("starts lean and micro computers with custom ContainerStartResources, clean logs, and exact cost metering", async () => {
    const w = await world({ IDLE_SLEEP_MINUTES: "120", OWNER_KEY_SHA256S: await sha256Hex(OWNER_KEY) });
    const leanRes = await w.fetch(apiRequest("POST", "/v1/computers", OWNER_KEY, { body: { name: "Coder", size: "lean" } }));
    expect(leanRes.status).toBe(201);
    const leanId = (await body(leanRes)).computer.id as string;
    const microRes = await w.fetch(apiRequest("POST", "/v1/computers", OWNER_KEY, { body: { name: "Light", size: "micro" } }));
    expect(microRes.status).toBe(201);
    const microId = (await body(microRes)).computer.id as string;

    expect(w.containers.get(leanId)!.starts[0]).toMatchObject({ instance: { vcpu: 2, memoryMib: 4096, diskMb: 20000 } });
    expect(w.containers.get(microId)!.starts[0]).toMatchObject({ instance: { vcpu: 1, memoryMib: 2048, diskMb: 12000 } });

    const logged = lines(w.logs);
    expect(logged.some((line) => line.includes(`${leanId} starting (generation 1, 2vcpu/4096MiB/20000MB,`))).toBe(true);
    expect(logged.some((line) => line.includes(`${microId} starting (generation 1, 1vcpu/2048MiB/12000MB,`))).toBe(true);
    expect(logged.some((line) => line.includes("[object Object]"))).toBe(false);

    await w.advance(60 * MINUTE);
    expect((await w.fetch(apiRequest("POST", `/v1/computers/${leanId}/sleep`, OWNER_KEY))).status).toBe(200);
    expect((await w.fetch(apiRequest("POST", `/v1/computers/${microId}/sleep`, OWNER_KEY))).status).toBe(200);

    const trials = w.trials.instances.get("trials") as unknown as { ctx: { storage: { sql: { exec(q: string): { toArray(): Array<{ service: string; units: number; micros: number }> } } } } };
    const rows = trials.ctx.storage.sql.exec("SELECT service, units, micros FROM spend WHERE service = 'box'").toArray();
    const totalMicros = rows.reduce((sum, row) => sum + row.micros, 0);
    expect(totalMicros).toBe(41_040 + 21_024);
  });

  it("logs instance changes cleanly, bills the active shape until restart, and boots on the new custom shape on wake", async () => {
    const w = await world({ IDLE_SLEEP_MINUTES: "120", OWNER_KEY_SHA256S: await sha256Hex(OWNER_KEY) });
    const created = await w.fetch(apiRequest("POST", "/v1/computers", OWNER_KEY, { body: { name: "Flex", size: "standard" } }));
    const id = (await body(created)).computer.id as string;
    await w.advance(MINUTE);

    const patched = await w.fetch(apiRequest("PATCH", `/v1/computers/${id}`, OWNER_KEY, { body: { size: "lean" } }));
    expect(patched.status).toBe(200);
    expect((await body(patched)).computer.size).toBe("lean");
    expect(lines(w.logs).some((line) => line.includes(`${id} instance changed from standard-2 to 2vcpu/4096MiB/20000MB (takes effect on next start)`))).toBe(true);

    const unchanged = await w.fetch(apiRequest("PATCH", `/v1/computers/${id}`, OWNER_KEY, { body: { size: "lean" } }));
    expect(unchanged.status).toBe(200);
    expect(lines(w.logs).filter((line) => line.includes("instance changed from"))).toHaveLength(1);

    await w.advance(59 * MINUTE);
    await w.fetch(apiRequest("POST", `/v1/computers/${id}/sleep`, OWNER_KEY));

    const trials = w.trials.instances.get("trials") as unknown as { ctx: { storage: { sql: { exec(q: string): { toArray(): Array<{ micros: number }> } } } } };
    const beforeWakeMicros = trials.ctx.storage.sql.exec("SELECT micros FROM spend WHERE service = 'box'").toArray().reduce((sum, row) => sum + row.micros, 0);
    expect(beforeWakeMicros).toBe(57_024);

    await w.fetch(apiRequest("POST", `/v1/computers/${id}/wake`, OWNER_KEY));
    expect(w.containers.get(id)!.starts.at(-1)).toMatchObject({ instance: SIZES.lean });
    await w.advance(60 * MINUTE);
    await w.fetch(apiRequest("POST", `/v1/computers/${id}/sleep`, OWNER_KEY));

    const afterWakeMicros = trials.ctx.storage.sql.exec("SELECT micros FROM spend WHERE service = 'box'").toArray().reduce((sum, row) => sum + row.micros, 0);
    expect(afterWakeMicros - beforeWakeMicros).toBe(41_040);
  });
});

describe("unified thin carry pack script", () => {
  it("unifies every pattern from box-disposable PACK_EXCLUDE_PATTERNS into CARRY_EXCLUDE_PATTERNS", () => {
    for (const pattern of PACK_EXCLUDE_PATTERNS) {
      const expected = pattern.startsWith("home/") ? pattern.slice("home/".length) : pattern;
      expect(CARRY_EXCLUDE_PATTERNS, pattern).toContain(expected);
    }
    for (const extra of [".cache", ".laterdog-engine/cli", "node_modules", "target/debug", ".venv"]) {
      expect(CARRY_EXCLUDE_PATTERNS).toContain(extra);
    }
  });

  it("keeps dotfiles, auth, Chromium cookies, work-folders, release binaries and .laterdog-keep trees while skipping caches and heavy build dirs", () => {
    const srcHome = tempDir("laterdog-carry-src-");
    const dstHome = tempDir("laterdog-carry-dst-");

    writeAged(join(srcHome, ".bashrc"), "export EDITOR=vim\n", 100);
    writeAged(join(srcHome, ".gitconfig"), "[user]\nname = Dog\n", 100);
    writeAged(join(srcHome, ".ssh", "id_ed25519"), "PRIVATE-KEY", 100);
    writeAged(join(srcHome, ".claude", ".credentials.json"), '{"ok":true}', 100);
    writeAged(join(srcHome, ".codex", "auth.json"), '{"token":"abc"}', 100);
    writeAged(join(srcHome, ".laterdog-engine", "work-folders", "wf1", "grant.json"), '{"id":"wf1"}', 100);
    writeAged(join(srcHome, ".config", "chromium", "Local State"), '{"os_crypt":{}}', 100);
    writeAged(join(srcHome, ".config", "chromium", "Default", "Network", "Cookies"), "sqlite-cookies", 100);
    writeAged(join(srcHome, "notes", "report [final] *.md"), "# Notes\n", 100);
    writeAged(join(srcHome, "app", "src", "index.ts"), "export const x = 1;\n", 100);
    writeAged(join(srcHome, "crate", "target", "release", "app"), "release-bin", 100);

    writeAged(join(srcHome, ".laterdog-engine", "cli", "claude", "bin"), "huge-cli", 100);
    writeAged(join(srcHome, ".npm", "_cacache", "blob"), "npm-cache", 100);
    writeAged(join(srcHome, ".local", "share", "pnpm", "store", "v10", "x"), "pnpm-store", 100);
    writeAged(join(srcHome, ".cargo", "registry", "cache", "crate.crate"), "cargo-cache", 100);
    writeAged(join(srcHome, ".cache", "pip", "wheel.whl"), "pip-cache", 100);
    writeAged(join(srcHome, ".cache", "misc", "temp.bin"), "misc-cache", 100);
    writeAged(join(srcHome, ".config", "chromium", "Default", "Cache", "data_0"), "browser-cache", 100);
    writeAged(join(srcHome, ".config", "chromium", "Default", "Code Cache", "js", "x"), "code-cache", 100);
    writeAged(join(srcHome, ".config", "chromium", "Default", "Service Worker", "CacheStorage", "obj"), "sw-cache", 100);
    writeAged(join(srcHome, ".config", "chromium", "Crashpad", "dump"), "crash-dump", 100);
    symlinkSync("host-1234", join(srcHome, ".config", "chromium", "SingletonLock"));
    writeAged(join(srcHome, ".config", "chromium", "SingletonCookie"), "cookie-lock", 100);
    writeAged(join(srcHome, ".Xauthority"), "xauth", 100);
    writeAged(join(srcHome, "scratch.tmp"), "tmp-file", 100);
    writeAged(join(srcHome, "app", "node_modules", "pkg", "index.js"), "huge-nm", 100);
    writeAged(join(srcHome, "app", ".venv", "bin", "python"), "venv-py", 100);
    writeAged(join(srcHome, "app", "__pycache__", "mod.pyc"), "pyc", 100);
    writeAged(join(srcHome, "app", ".next", "cache", "webpack"), "next-cache", 100);
    writeAged(join(srcHome, "app", ".git", "HEAD"), "ref: refs/heads/main\n", 100);
    writeAged(join(srcHome, "app", ".git", "laterdog-installed-lock"), "old-lock-hash\n", 100);
    writeAged(join(srcHome, "crate", "target", "debug", "deps.rlib"), "debug-build", 100);
    writeAged(join(srcHome, "crate", "target", "release", "incremental", "dep.o"), "rel-inc", 100);
    writeAged(join(srcHome, "crate", "target", "doc", "index.html"), "rustdoc", 100);

    writeAged(join(srcHome, "kept-proj", ".laterdog-keep"), "", 100);
    writeAged(join(srcHome, "kept-proj", "node_modules", "saved", "index.js"), "kept-nm", 100);
    writeAged(join(srcHome, "kept-proj", "target", "debug", "saved.bin"), "kept-debug", 100);
    writeAged(join(srcHome, "kept-direct", "node_modules", ".laterdog-keep"), "", 100);
    writeAged(join(srcHome, "kept-direct", "node_modules", "pinned.js"), "pinned-nm", 100);
    writeAged(join(srcHome, ".cache", "kept-cache", ".laterdog-keep"), "", 100);
    writeAged(join(srcHome, ".cache", "kept-cache", "model.bin"), "kept-cache-blob", 100);

    const archive = execFileSync("bash", ["-c", carryPackScript(srcHome)], { maxBuffer: 16 * 1024 * 1024 });
    expect(archive.byteLength).toBeGreaterThan(0);
    execFileSync("tar", ["-C", dstHome, "-xzpf", "-"], { input: archive });

    expect(readFileSync(join(dstHome, ".bashrc"), "utf8")).toBe("export EDITOR=vim\n");
    expect(readFileSync(join(dstHome, ".gitconfig"), "utf8")).toContain("Dog");
    expect(readFileSync(join(dstHome, ".ssh", "id_ed25519"), "utf8")).toBe("PRIVATE-KEY");
    expect(readFileSync(join(dstHome, ".claude", ".credentials.json"), "utf8")).toBe('{"ok":true}');
    expect(readFileSync(join(dstHome, ".codex", "auth.json"), "utf8")).toBe('{"token":"abc"}');
    expect(readFileSync(join(dstHome, ".laterdog-engine", "work-folders", "wf1", "grant.json"), "utf8")).toBe('{"id":"wf1"}');
    expect(readFileSync(join(dstHome, ".config", "chromium", "Default", "Network", "Cookies"), "utf8")).toBe("sqlite-cookies");
    expect(readFileSync(join(dstHome, "notes", "report [final] *.md"), "utf8")).toBe("# Notes\n");
    expect(readFileSync(join(dstHome, "app", "src", "index.ts"), "utf8")).toBe("export const x = 1;\n");
    expect(readFileSync(join(dstHome, "app", ".git", "HEAD"), "utf8")).toBe("ref: refs/heads/main\n");
    expect(readFileSync(join(dstHome, "crate", "target", "release", "app"), "utf8")).toBe("release-bin");

    expect(readFileSync(join(dstHome, "kept-proj", "node_modules", "saved", "index.js"), "utf8")).toBe("kept-nm");
    expect(readFileSync(join(dstHome, "kept-proj", "target", "debug", "saved.bin"), "utf8")).toBe("kept-debug");
    expect(readFileSync(join(dstHome, "kept-direct", "node_modules", "pinned.js"), "utf8")).toBe("pinned-nm");
    expect(readFileSync(join(dstHome, ".cache", "kept-cache", "model.bin"), "utf8")).toBe("kept-cache-blob");

    for (const skipped of [
      join(dstHome, ".laterdog-engine", "cli"),
      join(dstHome, ".npm", "_cacache"),
      join(dstHome, ".local", "share", "pnpm", "store"),
      join(dstHome, ".cargo", "registry", "cache"),
      join(dstHome, ".cache", "pip"),
      join(dstHome, ".cache", "misc"),
      join(dstHome, ".config", "chromium", "Default", "Cache"),
      join(dstHome, ".config", "chromium", "Default", "Code Cache"),
      join(dstHome, ".config", "chromium", "Default", "Service Worker", "CacheStorage"),
      join(dstHome, ".config", "chromium", "Crashpad"),
      join(dstHome, ".config", "chromium", "SingletonLock"),
      join(dstHome, ".config", "chromium", "SingletonCookie"),
      join(dstHome, ".Xauthority"),
      join(dstHome, "scratch.tmp"),
      join(dstHome, "app", "node_modules"),
      join(dstHome, "app", ".venv"),
      join(dstHome, "app", "__pycache__"),
      join(dstHome, "app", ".next", "cache"),
      join(dstHome, "app", ".git", "laterdog-installed-lock"),
      join(dstHome, "crate", "target", "debug"),
      join(dstHome, "crate", "target", "release", "incremental"),
      join(dstHome, "crate", "target", "doc"),
    ]) {
      expect(existsSync(skipped), skipped).toBe(false);
    }
  });
});

describe("pre-sleep disk hygiene script", () => {
  it("always cleans stale /tmp (>1h) and disposable caches while preserving Rust targets below 75% disk usage", () => {
    const root = tempDir("laterdog-trim-low-");
    const home = join(root, "home");
    const tmpDir = join(root, "tmp");
    const outside = join(root, "outside.txt");
    mkdirSync(home, { recursive: true });
    mkdirSync(tmpDir, { recursive: true });

    writeAged(outside, "never-touch", 7200);
    writeAged(join(home, ".npm", "_cacache", "a.blob"), new Uint8Array(8192).fill(1), 10);
    writeAged(join(home, ".cache", "pip", "b.whl"), new Uint8Array(4096).fill(2), 10);
    writeAged(join(home, ".config", "chromium", "Default", "Code Cache", "js", "c"), new Uint8Array(4096).fill(3), 10);
    writeAged(join(home, ".config", "chromium", "Default", "Network", "Cookies"), "keep-cookies", 7200);
    writeAged(join(home, "app", "__pycache__", "m.pyc"), new Uint8Array(2048).fill(4), 10);
    writeAged(join(home, "app", "node_modules", ".vite", "deps.js"), new Uint8Array(2048).fill(5), 10);
    writeAged(join(home, "app", "node_modules", "pkg", "index.js"), "keep-nm", 10);
    writeAged(join(home, "crate", "target", "debug", "build.o"), new Uint8Array(16384).fill(6), 7200);
    writeAged(join(home, "crate", "target", "release", "incremental", "r.o"), new Uint8Array(4096).fill(7), 7200);
    writeAged(join(home, "crate", "target", "doc", "index.html"), new Uint8Array(4096).fill(8), 7200);
    writeAged(join(home, "kept-proj", ".laterdog-keep"), "", 7200);
    writeAged(join(home, "kept-proj", "__pycache__", "saved.pyc"), "keep-me", 7200);
    mkdirSync(join(home, ".cache"), { recursive: true });
    symlinkSync(outside, join(home, ".cache", "uv"));

    writeAged(join(tmpDir, "stale.log"), new Uint8Array(6144).fill(9), 7200);
    writeAged(join(tmpDir, "fresh.log"), "recent-tmp", 120);
    writeAged(join(tmpDir, ".X11-unix", "X0"), "x11", 7200);
    writeAged(join(tmpDir, "laterdog-ipc.sock"), "ipc", 7200);
    writeAged(join(tmpDir, "dbus-session"), "dbus", 7200);

    const out = execFileSync("bash", ["-c", preSleepTrimScript({ home, tmpDir, tmpMaxAgeS: 3600, pressurePercent: 101 })], { encoding: "utf8" });
    const report = parsePreSleepTrim(out);
    expect(report).not.toBeNull();
    expect(report!.trimmedRust).toBe(false);
    expect(report!.cachesBytes).toBe(8192 + 4096 + 4096 + 2048 + 2048);
    expect(report!.tmpBytes).toBe(6144);
    expect(report!.rustBytes).toBe(0);
    expect(report!.reclaimedBytes).toBe(8192 + 4096 + 4096 + 2048 + 2048 + 6144);
    expect(report!.totalBytes).toBeGreaterThan(0);

    expect(existsSync(join(home, ".npm", "_cacache", "a.blob"))).toBe(false);
    expect(existsSync(join(home, ".cache", "pip", "b.whl"))).toBe(false);
    expect(existsSync(join(home, ".config", "chromium", "Default", "Code Cache", "js", "c"))).toBe(false);
    expect(existsSync(join(home, "app", "__pycache__", "m.pyc"))).toBe(false);
    expect(existsSync(join(home, "app", "node_modules", ".vite", "deps.js"))).toBe(false);
    expect(existsSync(join(tmpDir, "stale.log"))).toBe(false);

    expect(existsSync(outside)).toBe(true);
    expect(existsSync(join(home, ".config", "chromium", "Default", "Network", "Cookies"))).toBe(true);
    expect(existsSync(join(home, "app", "node_modules", "pkg", "index.js"))).toBe(true);
    expect(existsSync(join(home, "kept-proj", "__pycache__", "saved.pyc"))).toBe(true);
    expect(existsSync(join(tmpDir, "fresh.log"))).toBe(true);
    expect(existsSync(join(tmpDir, ".X11-unix", "X0"))).toBe(true);
    expect(existsSync(join(tmpDir, "laterdog-ipc.sock"))).toBe(true);
    expect(existsSync(join(tmpDir, "dbus-session"))).toBe(true);
    expect(existsSync(join(home, "crate", "target", "debug", "build.o"))).toBe(true);
    expect(existsSync(join(home, "crate", "target", "release", "incremental", "r.o"))).toBe(true);
    expect(existsSync(join(home, "crate", "target", "doc", "index.html"))).toBe(true);
  });

  it("also trims Rust target/debug, target/release/incremental, and target/doc at >=75% disk usage while honoring .laterdog-keep and keeping release binaries", () => {
    const root = tempDir("laterdog-trim-high-");
    const home = join(root, "home");
    const tmpDir = join(root, "tmp");
    mkdirSync(home, { recursive: true });
    mkdirSync(tmpDir, { recursive: true });

    writeAged(join(home, "crate", "target", "debug", "deps", "lib.rlib"), new Uint8Array(16384).fill(1), 10);
    writeAged(join(home, "crate", "target", "release", "incremental", "inc.o"), new Uint8Array(8192).fill(2), 10);
    writeAged(join(home, "crate", "target", "doc", "crate", "index.html"), new Uint8Array(4096).fill(3), 10);
    writeAged(join(home, "crate", "target", "release", "my-bin"), "compiled-release", 10);
    writeAged(join(home, "kept-crate", ".laterdog-keep"), "", 10);
    writeAged(join(home, "kept-crate", "target", "debug", "saved.rlib"), "kept-debug", 10);
    writeAged(join(home, "kept-target", "target", ".laterdog-keep"), "", 10);
    writeAged(join(home, "kept-target", "target", "doc", "kept.html"), "kept-doc", 10);
    writeAged(join(home, "kept-sub", "target", "debug", ".laterdog-keep"), "", 10);
    writeAged(join(home, "kept-sub", "target", "debug", "pinned.rlib"), "pinned-debug", 10);

    const out = execFileSync("bash", ["-c", preSleepTrimScript({ home, tmpDir, pressurePercent: 0 })], { encoding: "utf8" });
    const report = parsePreSleepTrim(out);
    expect(report).not.toBeNull();
    expect(report!.trimmedRust).toBe(true);
    expect(report!.rustBytes).toBe(16384 + 8192 + 4096);
    expect(report!.reclaimedBytes).toBe(16384 + 8192 + 4096);

    expect(existsSync(join(home, "crate", "target", "debug"))).toBe(false);
    expect(existsSync(join(home, "crate", "target", "release", "incremental"))).toBe(false);
    expect(existsSync(join(home, "crate", "target", "doc"))).toBe(false);
    expect(readFileSync(join(home, "crate", "target", "release", "my-bin"), "utf8")).toBe("compiled-release");
    expect(existsSync(join(home, "kept-crate", "target", "debug", "saved.rlib"))).toBe(true);
    expect(existsSync(join(home, "kept-target", "target", "doc", "kept.html"))).toBe(true);
    expect(existsSync(join(home, "kept-sub", "target", "debug", "pinned.rlib"))).toBe(true);
  });

  it("parses and formats pre-sleep trim reports cleanly across edge cases", () => {
    expect(PRE_SLEEP_TRIM_PRESSURE_PERCENT).toBe(75);
    expect(PRE_SLEEP_TRIM_TIMEOUT_MS).toBeGreaterThan(0);
    expect(parsePreSleepTrim("")).toBeNull();
    expect(parsePreSleepTrim("noise without keys")).toBeNull();

    const parsed = parsePreSleepTrim(
      [
        "caches_bytes=52428800",
        "tmp_bytes=10485760",
        "rust_bytes=1073741824",
        "reclaimed_bytes=1136656384",
        "trimmed_rust=1",
        "used_before=17179869184",
        "used_after=16043212800",
        "total_bytes=21474836480",
        "used_percent=75",
      ].join("\n"),
    );
    expect(parsed).toEqual({
      cachesBytes: 52_428_800,
      tmpBytes: 10_485_760,
      rustBytes: 1_073_741_824,
      reclaimedBytes: 1_136_656_384,
      trimmedRust: true,
      usedBefore: 17_179_869_184,
      usedAfter: 16_043_212_800,
      totalBytes: 21_474_836_480,
      usedPercent: 75,
    });
    expect(formatPreSleepTrimLine("cmp_abcdefghij23", parsed!)).toBe(
      "laterdog computers: cmp_abcdefghij23 pre-sleep trim reclaimed 1.1 GB (caches 50 MB, tmp 10 MB, rust 1.0 GB); disk holds 14.9 of 20.0 GB (75%)",
    );
    expect(
      formatPreSleepTrimLine("cmp_abcdefghij23", { cachesBytes: 0, tmpBytes: 0, rustBytes: 0, reclaimedBytes: 0, trimmedRust: false }),
    ).toBe("laterdog computers: cmp_abcdefghij23 pre-sleep trim reclaimed 0 MB");
  });
});

describe("DogComputer pre-sleep trim lifecycle", () => {
  async function running(w: World): Promise<string> {
    const res = await w.fetch(apiRequest("POST", "/v1/computers", OWNER_KEY, { body: { size: "lean" } }));
    const id = (await body(res)).computer.id as string;
    await w.advance(MINUTE);
    return id;
  }

  it("runs pre-sleep trim after quitting Chromium and before sync/snapshot, logging reclaimed bytes", async () => {
    const w = await world();
    const id = await running(w);
    const container = w.containers.get(id)!;
    container.reply = (cmd) =>
      isTrim(cmd)
        ? {
            stdout: [
              "caches_bytes=20971520",
              "tmp_bytes=5242880",
              "rust_bytes=0",
              "reclaimed_bytes=26214400",
              "trimmed_rust=0",
              "used_after=4294967296",
              "total_bytes=21474836480",
              "used_percent=20",
            ].join("\n"),
          }
        : undefined;
    const before = container.execs.length;
    const slept = await w.fetch(apiRequest("POST", `/v1/computers/${id}/sleep`, OWNER_KEY));
    expect(slept.status).toBe(200);
    expect((await body(slept)).computer.state).toBe("sleeping");

    const after = container.execs.slice(before);
    const quitAt = after.findIndex((entry) => isQuit(entry.cmd));
    const trimAt = after.findIndex((entry) => isTrim(entry.cmd));
    const syncAt = after.findIndex((entry) => entry.cmd.includes("sync"));
    expect(quitAt).toBeGreaterThanOrEqual(0);
    expect(trimAt).toBeGreaterThan(quitAt);
    expect(syncAt).toBeGreaterThan(trimAt);
    expect(after[trimAt]!.options?.user).toBe("1000:1000");
    expect(container.snapshots).toBe(1);
    expect(lines(w.logs).some((line) => line.startsWith(`laterdog computers: ${id} pre-sleep trim reclaimed 25 MB`))).toBe(true);
  });

  it("never fails or blocks sleep when pre-sleep trim exits non-zero, throws, or times out", async () => {
    const w = await world();
    const id = await running(w);
    const container = w.containers.get(id)!;

    container.reply = (cmd) => (isTrim(cmd) ? { exitCode: 2, stderr: "permission denied" } : undefined);
    expect((await w.fetch(apiRequest("POST", `/v1/computers/${id}/sleep`, OWNER_KEY))).status).toBe(200);
    expect((await read(w, id)).state).toBe("sleeping");
    expect(container.snapshots).toBe(1);
    expect(lines(w.warnings).some((line) => line.includes(`${id} pre-sleep trim failed (exit 2: permission denied)`))).toBe(true);

    await w.fetch(apiRequest("POST", `/v1/computers/${id}/wake`, OWNER_KEY));
    await w.advance(MINUTE);
    const origExec = container.exec.bind(container);
    container.exec = async (cmd, options) => {
      if (isTrim(cmd)) throw new Error("exec transport dropped");
      return origExec(cmd, options);
    };
    expect((await w.fetch(apiRequest("POST", `/v1/computers/${id}/sleep`, OWNER_KEY))).status).toBe(200);
    expect((await read(w, id)).state).toBe("sleeping");
    expect(container.snapshots).toBe(2);
    expect(lines(w.warnings).some((line) => line.includes(`${id} pre-sleep trim failed: exec transport dropped`))).toBe(true);

    await w.fetch(apiRequest("POST", `/v1/computers/${id}/wake`, OWNER_KEY));
    await w.advance(MINUTE);
    container.exec = origExec;
    container.reply = (cmd) => {
      if (!isTrim(cmd)) return undefined;
      w.clock.now += PRE_SLEEP_TRIM_TIMEOUT_MS + 1000;
      return { exitCode: 124 };
    };
    expect((await w.fetch(apiRequest("POST", `/v1/computers/${id}/sleep`, OWNER_KEY))).status).toBe(200);
    expect((await read(w, id)).state).toBe("sleeping");
    expect(container.snapshots).toBe(3);
    expect(lines(w.warnings).some((line) => line.includes(`${id} pre-sleep trim timed out`))).toBe(true);
  });
});

describe("seamless image-upgrade carry with an environment", () => {
  const REPO = "acme/site";

  async function readyEnvironment(w: World, snapshotBase: number): Promise<string> {
    const res = await w.fetch(apiRequest("POST", "/v1/environments", OWNER_KEY, { body: { repository: REPO } }));
    const key = (await body(res)).environment.key as string;
    w.containers.get(builderName("registry", key))!.snapshots = snapshotBase;
    await w.advance(MINUTE);
    return key;
  }

  it("boots from the new image's ready environment snapshot, unpacks thin carry on top, and runs maintenance", async () => {
    const w = await world();
    await readyEnvironment(w, 100);
    const created = await w.fetch(apiRequest("POST", "/v1/computers", OWNER_KEY, { body: { size: "lean", repository: REPO } }));
    const id = (await body(created)).computer.id as string;
    await w.advance(MINUTE);

    fakeImages.desktop = `${FAKE_IMAGE}@sha256:v2`;
    const newEnvKey = await readyEnvironment(w, 200);

    const container = w.containers.get(id)!;
    const carried = new Uint8Array([1, 2, 3, 4, 5]);
    container.reply = (cmd) => {
      if (isPack(cmd)) return { stdout: carried };
      if (isMaintenance(cmd)) return { stdout: "laterdog-maintenance fetched=1 installed=0\n" };
      return undefined;
    };

    const updated = await w.fetch(apiRequest("POST", `/v1/computers/${id}/update`, OWNER_KEY));
    expect(updated.status).toBe(200);
    expect(container.starts.at(-1)).toMatchObject({ instance: SIZES.lean, containerSnapshot: { id: "snapshot-201" } });

    await w.advance(MINUTE);
    expect(container.execs.some((entry) => isUnpack(entry.cmd))).toBe(true);
    expect(container.execs.some((entry) => isMaintenance(entry.cmd))).toBe(true);
    const current = await read(w, id);
    expect(current.state).toBe("running");
    expect(current.environment).toMatchObject({ repository: REPO, restoredFrom: "snapshot-201", maintenance: { fetched: "yes", installed: "no" } });
    const listed = (await body(await w.fetch(apiRequest("GET", "/v1/environments", OWNER_KEY)))).environments;
    expect(listed.some((env: { key: string; state: string }) => env.key === newEnvKey && env.state === "fresh")).toBe(true);
  });

  it("starts building the new image's environment and rehydrates via maintenance when no new environment snapshot exists yet", async () => {
    const w = await world();
    await readyEnvironment(w, 100);
    const created = await w.fetch(apiRequest("POST", "/v1/computers", OWNER_KEY, { body: { size: "lean", repository: REPO } }));
    const id = (await body(created)).computer.id as string;
    await w.advance(MINUTE);

    fakeImages.desktop = `${FAKE_IMAGE}@sha256:v3`;
    const container = w.containers.get(id)!;
    container.reply = (cmd) => {
      if (isPack(cmd)) return { stdout: new Uint8Array([9, 8, 7]) };
      if (isMaintenance(cmd)) return { stdout: "laterdog-maintenance fetched=1 installed=1\n" };
      return undefined;
    };

    const updated = await w.fetch(apiRequest("POST", `/v1/computers/${id}/update`, OWNER_KEY));
    expect(updated.status).toBe(200);
    expect(container.starts.at(-1)).toMatchObject({ image: `${FAKE_IMAGE}@sha256:v3`, instance: SIZES.lean });

    await w.advance(MINUTE);
    const current = await read(w, id);
    expect(current.state).toBe("running");
    expect(current.environment).toMatchObject({ repository: REPO, maintenance: { fetched: "yes", installed: "yes" } });
    expect(current.environment.restoredFrom).toBeUndefined();
    const envs = (await body(await w.fetch(apiRequest("GET", "/v1/environments", OWNER_KEY)))).environments;
    expect(envs).toEqual([expect.objectContaining({ repository: REPO, state: "fresh" })]);
  });

  it("restores the prior environment record cleanly if unpack fails during an image update", async () => {
    const w = await world();
    await readyEnvironment(w, 100);
    const created = await w.fetch(apiRequest("POST", "/v1/computers", OWNER_KEY, { body: { size: "lean", repository: REPO } }));
    const id = (await body(created)).computer.id as string;
    await w.advance(MINUTE);

    fakeImages.desktop = `${FAKE_IMAGE}@sha256:v4`;
    await readyEnvironment(w, 300);

    const container = w.containers.get(id)!;
    container.reply = (cmd) => {
      if (isPack(cmd)) return { stdout: new Uint8Array([1, 2, 3]) };
      if (isUnpack(cmd)) return { exitCode: 2, stderr: "corrupt archive" };
      return undefined;
    };

    await w.fetch(apiRequest("POST", `/v1/computers/${id}/update`, OWNER_KEY));
    await w.advance(MINUTE);
    const current = await read(w, id);
    expect(current.state).toBe("running");
    expect(current.environment).toMatchObject({ repository: REPO, restoredFrom: "snapshot-101" });
    expect(container.starts.at(-1)).toMatchObject({ containerSnapshot: { id: "snapshot-1" } });
  });
});
