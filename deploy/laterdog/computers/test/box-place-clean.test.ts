import { afterEach, describe, expect, it } from "vitest";
import { packExcludes } from "../container/box-pack.mjs";
import { CACHE_PACK_EXCLUDES, DISPOSABLE_DIR_NAMES, HOME_CACHE_DIRS, NOISE_ANYWHERE, NOISE_IN_BROWSER, PACK_EXCLUDE_PATTERNS, PROJECT_CACHE_DIRS, dogPackExcludes } from "../src/box-disposable";
import { noisePrune } from "../src/box-keeping";
import { PYTHON_PLACE_CLEAN_LIB, PYTHON_REST_PLACE_CLEAN, flushDogWorkFoldersScript } from "../src/box-place-clean";
import { CACHE_PACK_EXCLUDES as SPACE_CACHE_EXCLUDES } from "../src/box-space";

const childProcessModule = "node:child_process";
const cryptoModule = "node:crypto";
const fsModule = "node:fs";
const osModule = "node:os";
const pathModule = "node:path";
const { execFileSync } = await import(childProcessModule);
const { createHash } = await import(cryptoModule);
const { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } = await import(fsModule);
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
  const locks = join(root, "locks");
  mkdirSync(join(place, "data"), { recursive: true });
  mkdirSync(join(place, "engine-upper", "work-folders"), { recursive: true });
  mkdirSync(join(place, "engine-work"), { recursive: true });
  mkdirSync(join(place, "engine"), { recursive: true });
  mkdirSync(join(place, "tmp"), { recursive: true });
  mkdirSync(locks, { recursive: true });
  return { root, place, locks };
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
  opts: { aliases?: Array<{ name: string; target: string }>; linkProjects?: string[]; uri?: string; guest?: string; hashOverride?: string; checkedOverride?: unknown } = {},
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
    JSON.stringify({
      path: logicalPath,
      grant: { baseUrl: uri, guestId: guest },
      ...(opts.aliases ? { aliases: opts.aliases } : {}),
      ...(opts.linkProjects ? { linkProjects: opts.linkProjects } : {}),
    }),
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

function runPlaceClean(place: string, locks: string, uid = 39996): number {
  const out = execFileSync("python3", ["-I", "-c", PYTHON_REST_PLACE_CLEAN, place, String(uid), locks], { encoding: "utf8" });
  return Number(out.trim());
}

describe("unified disposable exclusion lists", () => {
  it("keeps box-space, box-save, box-keeping and container/box-pack derived from one deduplicated source", () => {
    expect(dogPackExcludes("dog-a").slice(0, PACK_EXCLUDE_PATTERNS.length)).toEqual(PACK_EXCLUDE_PATTERNS);
    expect(packExcludes("dog-a")).toEqual(dogPackExcludes("dog-a").map((pattern) => `--exclude=${pattern}`));
    expect(SPACE_CACHE_EXCLUDES).toEqual(CACHE_PACK_EXCLUDES);
    for (const name of [...NOISE_ANYWHERE, ...NOISE_IN_BROWSER]) expect(noisePrune("/home/dog/box/dog-a")).toContain(`-name '${name}'`);
    expect(new Set(PACK_EXCLUDE_PATTERNS).size).toBe(PACK_EXCLUDE_PATTERNS.length);
    expect(new Set(HOME_CACHE_DIRS).size).toBe(HOME_CACHE_DIRS.length);
    expect(new Set(PROJECT_CACHE_DIRS).size).toBe(PROJECT_CACHE_DIRS.length);
    expect(new Set(DISPOSABLE_DIR_NAMES).size).toBe(DISPOSABLE_DIR_NAMES.length);
  });
});

describe("safe rested-place WorkFolder verification and cleanup", () => {
  it("refuses to delete a WorkFolder when a file is added, deleted, chmodded or has release.json", () => {
    const { place, locks } = makePlace();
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

    runPlaceClean(place, locks);
    expect(existsSync(join(place, "data", "added", "untracked.txt"))).toBe(true);
    expect(existsSync(join(place, "data", "deleted", "keep.txt"))).toBe(true);
    expect(existsSync(join(place, "data", "chmodded", "run.sh"))).toBe(true);
    expect(existsSync(join(place, "data", "releasing", "f.txt"))).toBe(true);
    expect(existsSync(join(place, "engine-upper", "work-folders"))).toBe(true);
  });

  it("never follows symlinks outside data and refuses tampered aliases, bad metadata, wrong hash dir or path traversal", () => {
    const { root, place, locks } = makePlace();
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

    runPlaceClean(place, locks);
    expect(existsSync(join(outside, "secret.txt"))).toBe(true);
    expect(readFileSync(join(outside, "secret.txt"), "utf8")).toBe("must-survive");
    expect(existsSync(join(place, "data", ".laterdog-owned-work", "visible", "ok.txt"))).toBe(true);
    expect(existsSync(join(place, "data", "bad-hash", "f.txt"))).toBe(true);
    expect(existsSync(join(place, "data", "corrupt", "f.txt"))).toBe(true);
    expect(existsSync(join(place, "data", "no-checked", "f.txt"))).toBe(true);
    expect(existsSync(join(place, "data", "wrong-uri", "f.txt"))).toBe(true);
  });

  it("preserves .transcript-recovery, *.preserved files, uncheckpointed .jsonl transcripts and engine-upper/state while cleaning checkpointed providers and staging dirs", () => {
    const older = new Date(Date.now() - 600_000);
    const newer = new Date(Date.now() - 60_000);

    const recovery = makePlace();
    mkdirSync(join(recovery.place, "data", ".laterdog", "engine-launch", "run-123"), { recursive: true });
    writeFileSync(join(recovery.place, "data", ".laterdog", "engine-launch", "run-123", "mcp.json"), "{}");
    mkdirSync(join(recovery.place, "data", ".laterdog", "engine-launch", ".transcript-recovery"), { recursive: true });
    writeFileSync(join(recovery.place, "data", ".laterdog", "engine-launch", ".transcript-recovery", "abc.jsonl"), "{\"type\":\"turn\"}\n");
    mkdirSync(join(recovery.place, "data", ".laterdog", "attachments"), { recursive: true });
    writeFileSync(join(recovery.place, "data", ".laterdog", "attachments", "a.png"), "png");
    mkdirSync(join(recovery.place, "engine-upper", "state"), { recursive: true });
    writeFileSync(join(recovery.place, "engine-upper", "state", "t1.json"), "[]");
    mkdirSync(join(recovery.place, "engine-upper", "cli"), { recursive: true });
    writeFileSync(join(recovery.place, "engine-upper", "cli", "claude.js"), new Uint8Array(8192).fill(1));
    runPlaceClean(recovery.place, recovery.locks);
    expect(existsSync(join(recovery.place, "data", ".laterdog", "engine-launch", "run-123"))).toBe(false);
    expect(existsSync(join(recovery.place, "data", ".laterdog", "attachments"))).toBe(false);
    expect(existsSync(join(recovery.place, "data", ".laterdog", "engine-launch", ".transcript-recovery", "abc.jsonl"))).toBe(true);
    expect(existsSync(join(recovery.place, "engine-upper", "state", "t1.json"))).toBe(true);
    expect(existsSync(join(recovery.place, "engine-upper", "cli"))).toBe(false);

    const preserved = makePlace();
    mkdirSync(join(preserved.place, "data", ".laterdog", "providers", "claude"), { recursive: true });
    const aside = join(preserved.place, "data", ".laterdog", "providers", "claude", "s1.jsonl.preserved");
    writeFileSync(aside, "aside");
    utimesSync(aside, older, older);
    mkdirSync(join(preserved.place, "engine-upper", "state"), { recursive: true });
    writeFileSync(join(preserved.place, "engine-upper", "state", "t1.json"), "[]");
    utimesSync(join(preserved.place, "engine-upper", "state", "t1.json"), newer, newer);
    runPlaceClean(preserved.place, preserved.locks);
    expect(existsSync(aside)).toBe(true);
    expect(existsSync(join(preserved.place, "engine-upper", "state", "t1.json"))).toBe(true);

    const uncheckpointed = makePlace();
    mkdirSync(join(uncheckpointed.place, "data", ".laterdog", "providers", "claude"), { recursive: true });
    const freshJsonl = join(uncheckpointed.place, "data", ".laterdog", "providers", "claude", "live.jsonl");
    writeFileSync(freshJsonl, "{\"partial\":true}\n");
    utimesSync(freshJsonl, newer, newer);
    mkdirSync(join(uncheckpointed.place, "engine-upper", "state"), { recursive: true });
    writeFileSync(join(uncheckpointed.place, "engine-upper", "state", "t1.json"), "[]");
    utimesSync(join(uncheckpointed.place, "engine-upper", "state", "t1.json"), older, older);
    runPlaceClean(uncheckpointed.place, uncheckpointed.locks);
    expect(existsSync(freshJsonl)).toBe(true);
    expect(existsSync(join(uncheckpointed.place, "engine-upper", "state", "t1.json"))).toBe(true);

    const noReceipt = makePlace();
    mkdirSync(join(noReceipt.place, "data", ".laterdog", "providers", "claude"), { recursive: true });
    const orphanJsonl = join(noReceipt.place, "data", ".laterdog", "providers", "claude", "orphan.jsonl");
    writeFileSync(orphanJsonl, "{\"orphan\":true}\n");
    runPlaceClean(noReceipt.place, noReceipt.locks);
    expect(existsSync(orphanJsonl)).toBe(true);

    const checkpointed = makePlace();
    mkdirSync(join(checkpointed.place, "data", ".laterdog", "providers", "claude"), { recursive: true });
    const doneJsonl = join(checkpointed.place, "data", ".laterdog", "providers", "claude", "done.jsonl");
    writeFileSync(doneJsonl, new Uint8Array(8192).fill(2));
    utimesSync(doneJsonl, older, older);
    mkdirSync(join(checkpointed.place, "data", ".laterdog", "engine-launch", ".transcript-recovery"), { recursive: true });
    mkdirSync(join(checkpointed.place, "engine-upper", "state"), { recursive: true });
    writeFileSync(join(checkpointed.place, "engine-upper", "state", "t1.json"), "[]");
    utimesSync(join(checkpointed.place, "engine-upper", "state", "t1.json"), newer, newer);
    const freed = runPlaceClean(checkpointed.place, checkpointed.locks);
    expect(freed).toBeGreaterThanOrEqual(8);
    expect(existsSync(join(checkpointed.place, "data", ".laterdog"))).toBe(false);
    expect(existsSync(join(checkpointed.place, "engine-upper"))).toBe(false);
  });

  it("keeps clean shared projects transitively referenced by a dirty WorkFolder via aliases or linkProjects while reclaiming unreferenced clean projects", () => {
    const { place, locks } = makePlace();
    mkdirSync(join(place, "data", "reflow"), { recursive: true });
    writeFileSync(join(place, "data", "reflow", "lib.rs"), "clean-aliased-project");
    mkdirSync(join(place, "data", "base-lib"), { recursive: true });
    writeFileSync(join(place, "data", "base-lib", "core.ts"), "clean-transitive-project");
    mkdirSync(join(place, "data", "shared-lib"), { recursive: true });
    writeFileSync(join(place, "data", "shared-lib", "index.ts"), "clean-linked-project");
    mkdirSync(join(place, "data", "unreferenced"), { recursive: true });
    writeFileSync(join(place, "data", "unreferenced", "old.txt"), new Uint8Array(8192).fill(4));
    mkdirSync(join(place, "data", ".laterdog-owned-work", "visible"), { recursive: true });
    writeFileSync(join(place, "data", ".laterdog-owned-work", "visible", "todo.md"), "v1");
    symlinkSync("../../reflow", join(place, "data", ".laterdog-owned-work", "visible", "reflow"));
    mkdirSync(join(place, "data", ".laterdog", "workspaces", "dog-a"), { recursive: true });
    writeFileSync(join(place, "data", ".laterdog", "workspaces", "dog-a", "MEMORY.md"), "v1");

    const reflowWf = registerWorkFolder(place, "/data/reflow");
    const baseWf = registerWorkFolder(place, "/data/base-lib");
    const sharedWf = registerWorkFolder(place, "/data/shared-lib", { linkProjects: ["/data/base-lib"] });
    const unrefWf = registerWorkFolder(place, "/data/unreferenced");
    registerWorkFolder(place, "/data/.laterdog-owned-work/visible", { aliases: [{ name: "reflow", target: "/data/reflow" }] });
    registerWorkFolder(place, "/data/.laterdog/workspaces/dog-a", { linkProjects: ["/data/shared-lib"] });

    writeFileSync(join(place, "data", ".laterdog-owned-work", "visible", "todo.md"), "v2-dirty");
    writeFileSync(join(place, "data", ".laterdog", "workspaces", "dog-a", "MEMORY.md"), "v2-dirty");

    const freed = runPlaceClean(place, locks);
    expect(freed).toBeGreaterThanOrEqual(8);
    expect(existsSync(join(place, "data", "unreferenced"))).toBe(false);
    expect(existsSync(unrefWf.wfDir)).toBe(false);

    expect(existsSync(join(place, "data", ".laterdog-owned-work", "visible", "todo.md"))).toBe(true);
    expect(existsSync(join(place, "data", "reflow", "lib.rs"))).toBe(true);
    expect(existsSync(join(reflowWf.wfDir, "checked.json"))).toBe(true);
    expect(existsSync(join(place, "data", ".laterdog", "workspaces", "dog-a", "MEMORY.md"))).toBe(true);
    expect(existsSync(join(place, "data", "shared-lib", "index.ts"))).toBe(true);
    expect(existsSync(join(sharedWf.wfDir, "checked.json"))).toBe(true);
    expect(existsSync(join(place, "data", "base-lib", "core.ts"))).toBe(true);
    expect(existsSync(join(baseWf.wfDir, "checked.json"))).toBe(true);
  });

  it("cleans stale WorkFolder metadata when the checkout directory is already absent and rejects unsafe flush paths", () => {
    const { place, locks } = makePlace();
    const missingHash = hashOf("/data/already-gone");
    const wfDir = join(place, "engine-upper", "work-folders", missingHash);
    mkdirSync(wfDir, { recursive: true });
    writeFileSync(join(wfDir, "grant.json"), JSON.stringify({ path: "/data/already-gone", grant: { baseUrl: "https://h/x", guestId: "g" } }));
    writeFileSync(join(place, "engine-upper", "cli.bin"), new Uint8Array(4096).fill(1));

    const freedKb = runPlaceClean(place, locks);
    expect(freedKb).toBeGreaterThanOrEqual(4);
    expect(existsSync(join(place, "engine-upper"))).toBe(false);
    expect(existsSync(join(place, "engine-work"))).toBe(false);

    expect(() => flushDogWorkFoldersScript("dog-a", 30001, { places: "/tmp/../etc" })).toThrow();
    expect(() => flushDogWorkFoldersScript("dog-a", 30001, { profiles: "/tmp'; rm -rf /" })).toThrow();
  });
});

describe("root cleanup of a dog's folders", () => {
  it("deletes only inside the folder it was given, even where a folder on the way is a link", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "laterdog-nofollow-")));
    try {
      mkdirSync(join(root, "other", "inner"), { recursive: true });
      writeFileSync(join(root, "other", "inner", "kept.txt"), "kept");
      mkdirSync(join(root, "place", "data"), { recursive: true });
      symlinkSync(join(root, "other"), join(root, "place", "data", "swapped"));
      mkdirSync(join(root, "place", "data", "own", "deep"), { recursive: true });
      writeFileSync(join(root, "place", "data", "own", "deep", "gone.txt"), "gone");
      symlinkSync(join(root, "other"), join(root, "place", "data", "own", "link"));
      const run = [
        PYTHON_PLACE_CLEAN_LIB,
        "root = sys.argv[1]",
        "rm_tree_all(os.path.join(root, 'place', 'data', 'swapped', 'inner'))",
        "prune_empty_tree(os.path.join(root, 'place', 'data', 'swapped'))",
        "rm_tree_contents(os.path.join(root, 'place', 'data', 'own'))",
      ].join("\n");
      execFileSync("python3", ["-I", "-c", run, root], { encoding: "utf8" });
      expect(readFileSync(join(root, "other", "inner", "kept.txt"), "utf8")).toBe("kept");
      expect(readdirSync(join(root, "place", "data", "own"))).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
