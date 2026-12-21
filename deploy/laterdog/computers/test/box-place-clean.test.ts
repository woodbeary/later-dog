import { afterEach, describe, expect, it } from "vitest";
import { PACK_EXCLUDES as BOX_PACK_EXCLUDES } from "../container/box-pack.mjs";
import { CACHE_PACK_EXCLUDES, DISPOSABLE_DIR_NAMES, HOME_CACHE_DIRS, NOISE_DIR_NAMES, PACK_EXCLUDE_PATTERNS, PROJECT_CACHE_DIRS } from "../src/box-disposable";
import { NOISE_DIRS } from "../src/box-keeping";
import { PYTHON_REST_PLACE_CLEAN, flushDogWorkFoldersScript } from "../src/box-place-clean";
import { PACK_EXCLUDES as SAVE_PACK_EXCLUDES } from "../src/box-save";
import { CACHE_PACK_EXCLUDES as SPACE_CACHE_EXCLUDES } from "../src/box-space";

const childProcessModule = "node:child_process";
const cryptoModule = "node:crypto";
const fsModule = "node:fs";
const osModule = "node:os";
const pathModule = "node:path";
const { execFileSync } = await import(childProcessModule);
const { createHash } = await import(cryptoModule);
const { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } = await import(fsModule);
const { tmpdir } = await import(osModule);
const { join } = await import(pathModule);

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makePlace() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "laterdog-place-clean-")));
  roots.push(root);
  const place = join(root, "dog-a");
  mkdirSync(join(place, "data"), { recursive: true });
  mkdirSync(join(place, "engine-upper", "work-folders"), { recursive: true });
  mkdirSync(join(place, "engine-work"), { recursive: true });
  mkdirSync(join(place, "engine"), { recursive: true });
  mkdirSync(join(place, "tmp"), { recursive: true });
  return { root, place };
}

function hashOf(logicalPath: string): string {
  return createHash("sha256").update(logicalPath, "utf8").digest("hex");
}

function stampOf(fullPath: string): string {
  const st = lstatSync(fullPath, { bigint: true });
  return [st.dev, st.ino, st.size, st.mode, st.mtimeNs, st.ctimeNs].join(":");
}

function registerWorkFolder(
  place: string,
  logicalPath: string,
  opts: { aliases?: Array<{ name: string; target: string }>; uri?: string; guest?: string; hashOverride?: string; checkedOverride?: unknown } = {},
) {
  const rel = logicalPath.replace(/^\/data\//, "");
  const hostPath = join(place, "data", rel);
  const hash = opts.hashOverride ?? hashOf(logicalPath);
  const wfDir = join(place, "engine-upper", "work-folders", hash);
  mkdirSync(wfDir, { recursive: true });
  const uri = opts.uri ?? `https://home.example/api/work-folders/v1/dog-a/${hash}`;
  const guest = opts.guest ?? "cmp_test";
  writeFileSync(
    join(wfDir, "grant.json"),
    JSON.stringify({ path: logicalPath, grant: { baseUrl: uri, guestId: guest }, ...(opts.aliases ? { aliases: opts.aliases } : {}) }),
  );
  if (opts.checkedOverride !== undefined) {
    if (opts.checkedOverride !== null) writeFileSync(join(wfDir, "checked.json"), typeof opts.checkedOverride === "string" ? opts.checkedOverride : JSON.stringify(opts.checkedOverride));
    return { wfDir, hostPath, uri, guest };
  }
  const aliasNames = new Set((opts.aliases ?? []).map((a) => a.name));
  const files: Array<{ entry: { path: string; kind: string }; stamp: string }> = [];
  const walk = (dir: string, prefix: string): void => {
    for (const name of (readdirSync(dir) as string[]).sort()) {
      if (!prefix && aliasNames.has(name)) continue;
      const full = join(dir, name);
      const childRel = prefix ? `${prefix}/${name}` : name;
      const st = lstatSync(full, { bigint: true });
      files.push({ entry: { path: childRel, kind: st.isDirectory() ? "dir" : st.isSymbolicLink() ? "link" : "file" }, stamp: stampOf(full) });
      if (st.isDirectory()) walk(full, childRel);
    }
  };
  walk(hostPath, "");
  const rootSt = lstatSync(hostPath, { bigint: true });
  writeFileSync(join(wfDir, "checked.json"), JSON.stringify({ version: 1, uri, guest, rootId: `${rootSt.dev}:${rootSt.ino}`, files }));
  return { wfDir, hostPath, uri, guest };
}

function runPlaceClean(place: string, uid = 39996): number {
  const out = execFileSync("python3", ["-I", "-c", PYTHON_REST_PLACE_CLEAN, place, String(uid)], { encoding: "utf8" });
  return Number(out.trim());
}

describe("unified disposable exclusion lists", () => {
  it("keeps box-space, box-save, box-keeping and container/box-pack derived from one deduplicated source", () => {
    expect(SAVE_PACK_EXCLUDES).toEqual(PACK_EXCLUDE_PATTERNS);
    expect(BOX_PACK_EXCLUDES).toEqual(PACK_EXCLUDE_PATTERNS.map((pattern) => `--exclude=${pattern}`));
    expect(SPACE_CACHE_EXCLUDES).toEqual(CACHE_PACK_EXCLUDES);
    expect(NOISE_DIRS).toEqual(NOISE_DIR_NAMES);
    expect(new Set(PACK_EXCLUDE_PATTERNS).size).toBe(PACK_EXCLUDE_PATTERNS.length);
    expect(new Set(HOME_CACHE_DIRS).size).toBe(HOME_CACHE_DIRS.length);
    expect(new Set(PROJECT_CACHE_DIRS).size).toBe(PROJECT_CACHE_DIRS.length);
    expect(new Set(DISPOSABLE_DIR_NAMES).size).toBe(DISPOSABLE_DIR_NAMES.length);
  });
});

describe("safe rested-place WorkFolder verification and cleanup", () => {
  it("refuses to delete a WorkFolder when a file is added, deleted, chmodded or has release.json", () => {
    const { place } = makePlace();
    mkdirSync(join(place, "data", "added"), { recursive: true });
    writeFileSync(join(place, "data", "added", "a.txt"), "ok");
    registerWorkFolder(place, "/data/added");
    writeFileSync(join(place, "data", "added", "untracked.txt"), "unsaved");

    mkdirSync(join(place, "data", "deleted"), { recursive: true });
    writeFileSync(join(place, "data", "deleted", "keep.txt"), "keep");
    writeFileSync(join(place, "data", "deleted", "gone.txt"), "gone");
    registerWorkFolder(place, "/data/deleted");
    unlinkSync(join(place, "data", "deleted", "gone.txt"));

    mkdirSync(join(place, "data", "chmodded"), { recursive: true });
    writeFileSync(join(place, "data", "chmodded", "run.sh"), "#!/bin/sh\n");
    chmodSync(join(place, "data", "chmodded", "run.sh"), 0o644);
    registerWorkFolder(place, "/data/chmodded");
    chmodSync(join(place, "data", "chmodded", "run.sh"), 0o755);

    mkdirSync(join(place, "data", "releasing"), { recursive: true });
    writeFileSync(join(place, "data", "releasing", "f.txt"), "in-release");
    const relWf = registerWorkFolder(place, "/data/releasing");
    writeFileSync(join(relWf.wfDir, "release.json"), "{}");

    runPlaceClean(place);
    expect(existsSync(join(place, "data", "added", "untracked.txt"))).toBe(true);
    expect(existsSync(join(place, "data", "deleted", "keep.txt"))).toBe(true);
    expect(existsSync(join(place, "data", "chmodded", "run.sh"))).toBe(true);
    expect(existsSync(join(place, "data", "releasing", "f.txt"))).toBe(true);
    expect(existsSync(join(place, "engine-upper", "work-folders"))).toBe(true);
  });

  it("never follows symlinks outside data and refuses tampered aliases, bad metadata, wrong hash dir or path traversal", () => {
    const { root, place } = makePlace();
    const outside = join(root, "outside-dir");
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "secret.txt"), "must-survive");
    symlinkSync(outside, join(place, "data", "escaped"));
    registerWorkFolder(place, "/data/escaped", { checkedOverride: { version: 1, uri: "u", guest: "g", rootId: "0:0", files: [] } });

    mkdirSync(join(place, "data", ".laterdog-owned-work", "visible"), { recursive: true });
    writeFileSync(join(place, "data", ".laterdog-owned-work", "visible", "ok.txt"), "ok");
    symlinkSync(outside, join(place, "data", ".laterdog-owned-work", "visible", "proj"));
    registerWorkFolder(place, "/data/.laterdog-owned-work/visible", { aliases: [{ name: "proj", target: "/data/proj" }] });

    mkdirSync(join(place, "data", "bad-hash"), { recursive: true });
    writeFileSync(join(place, "data", "bad-hash", "f.txt"), "keep");
    registerWorkFolder(place, "/data/bad-hash", { hashOverride: "f".repeat(64) });

    mkdirSync(join(place, "data", "corrupt"), { recursive: true });
    writeFileSync(join(place, "data", "corrupt", "f.txt"), "keep");
    registerWorkFolder(place, "/data/corrupt", { checkedOverride: "{not-json" });

    mkdirSync(join(place, "data", "no-checked"), { recursive: true });
    writeFileSync(join(place, "data", "no-checked", "f.txt"), "keep");
    registerWorkFolder(place, "/data/no-checked", { checkedOverride: null });

    mkdirSync(join(place, "data", "wrong-uri"), { recursive: true });
    writeFileSync(join(place, "data", "wrong-uri", "f.txt"), "keep");
    const wrongUri = registerWorkFolder(place, "/data/wrong-uri");
    const parsed = JSON.parse(readFileSync(join(wrongUri.wfDir, "checked.json"), "utf8")) as Record<string, unknown>;
    writeFileSync(join(wrongUri.wfDir, "checked.json"), JSON.stringify({ ...parsed, uri: "https://other.example/x" }));

    const badTraversalHash = hashOf("/data/../outside-dir");
    mkdirSync(join(place, "engine-upper", "work-folders", badTraversalHash), { recursive: true });
    writeFileSync(join(place, "engine-upper", "work-folders", badTraversalHash, "grant.json"), JSON.stringify({ path: "/data/../outside-dir", grant: { baseUrl: "u", guestId: "g" } }));

    runPlaceClean(place);
    expect(existsSync(join(outside, "secret.txt"))).toBe(true);
    expect(readFileSync(join(outside, "secret.txt"), "utf8")).toBe("must-survive");
    expect(existsSync(join(place, "data", ".laterdog-owned-work", "visible", "ok.txt"))).toBe(true);
    expect(existsSync(join(place, "data", "bad-hash", "f.txt"))).toBe(true);
    expect(existsSync(join(place, "data", "corrupt", "f.txt"))).toBe(true);
    expect(existsSync(join(place, "data", "no-checked", "f.txt"))).toBe(true);
    expect(existsSync(join(place, "data", "wrong-uri", "f.txt"))).toBe(true);
  });

  it("cleans stale WorkFolder metadata when the checkout directory is already absent and rejects unsafe flush paths", () => {
    const { place } = makePlace();
    const missingHash = hashOf("/data/already-gone");
    const wfDir = join(place, "engine-upper", "work-folders", missingHash);
    mkdirSync(wfDir, { recursive: true });
    writeFileSync(join(wfDir, "grant.json"), JSON.stringify({ path: "/data/already-gone", grant: { baseUrl: "https://h/x", guestId: "g" } }));
    writeFileSync(join(place, "engine-upper", "cli.bin"), new Uint8Array(4096).fill(1));

    const freedKb = runPlaceClean(place);
    expect(freedKb).toBeGreaterThanOrEqual(4);
    expect(existsSync(join(place, "engine-upper"))).toBe(false);
    expect(existsSync(join(place, "engine-work"))).toBe(false);

    expect(() => flushDogWorkFoldersScript("dog-a", 30001, { places: "/tmp/../etc" })).toThrow();
    expect(() => flushDogWorkFoldersScript("dog-a", 30001, { profiles: "/tmp'; rm -rf /" })).toThrow();
  });
});
