import { spawn, spawnSync } from "node:child_process";
import { existsSync, lutimesSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { removeTempDir } from "../testing/cleanup.ts";
import { computerDiskScript, DISK_LIMITS, type DiskLimits, diskNote, readDiskReport } from "./computer-disk.ts";

const roots: string[] = [];

afterAll(async () => {
  for (const root of roots.splice(0)) await removeTempDir(root);
});

function computer() {
  const home = mkdtempSync(join(tmpdir(), "computer-disk-"));
  roots.push(home);
  return home;
}

function file(home: string, path: string, body = "x".repeat(8192)) {
  mkdirSync(join(home, path, ".."), { recursive: true });
  writeFileSync(join(home, path), body);
}

function ageEverything(folder: string, minutes = 24 * 60) {
  const old = new Date(Date.now() - minutes * 60_000);
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) ageEverything(path, minutes);
    lutimesSync(path, old, old);
  }
  lutimesSync(folder, old, old);
}

function git(cwd: string, ...args: string[]) {
  const done = spawnSync("git", ["-c", "user.email=dog@example.com", "-c", "user.name=dog", ...args], { cwd, encoding: "utf8" });
  expect(done.status, done.stderr).toBe(0);
}

function run(home: string, keep: string[] = [], limits: Partial<DiskLimits> = {}) {
  const done = spawnSync("bash", ["-c", computerDiskScript(keep, { ...DISK_LIMITS, tidyPercent: 0, warnPercent: 101, fullPercent: 101, ...limits })], { cwd: home, env: { ...process.env, HOME: home }, encoding: "utf8" });
  expect(done.status, done.stderr).toBe(0);
  return readDiskReport(done.stdout)!;
}

function project(home: string, path: string) {
  file(home, `${path}/package.json`, "{}");
  file(home, `${path}/pnpm-lock.yaml`, "");
  file(home, `${path}/src/page.ts`);
  file(home, `${path}/node_modules/react/index.js`);
}

describe("making room on a filling cloud computer", () => {
  it("removes only what can be rebuilt from idle projects", () => {
    const home = computer();
    project(home, "copy");
    file(home, "copy/.next/chunk.js");
    file(home, "copy/packages/cli/package.json", "{}");
    file(home, "copy/packages/cli/node_modules/a/index.js");
    file(home, "rust/Cargo.toml", "[package]");
    file(home, "rust/target/debug/app");
    file(home, ".npm/_cacache/blob");
    file(home, "no-lockfile/package.json", "{}");
    file(home, "no-lockfile/node_modules/hand-made/index.js");
    file(home, "notes/target/plan.txt");
    file(home, "notes/build/report.pdf");
    file(home, "copy/vendored/.git/HEAD", "ref: refs/heads/main");
    file(home, "copy/vendored/package.json", "{}");
    file(home, "copy/vendored/node_modules/b/index.js");
    project(home, "held");
    file(home, "held/.laterdog-keep", "");
    project(home, "running-now");
    project(home, "committed");
    git(join(home, "committed"), "init", "-q");
    git(join(home, "committed"), "add", "-f", "node_modules", "package.json");
    git(join(home, "committed"), "commit", "-qm", "vendored");
    ageEverything(home);
    project(home, "just-installed");

    const report = run(home, ["running-now"]);

    expect([...report.removed].sort()).toEqual([".npm/_cacache", "copy/.next", "copy/node_modules", "copy/packages/cli/node_modules", "rust/target"]);
    expect(existsSync(join(home, "copy/src/page.ts"))).toBe(true);
    expect(existsSync(join(home, "copy/node_modules"))).toBe(false);
    for (const kept of ["no-lockfile", "held", "running-now", "committed", "just-installed"]) expect(existsSync(join(home, kept, "node_modules")), kept).toBe(true);
    expect(existsSync(join(home, "copy/vendored/node_modules"))).toBe(true);
    expect(existsSync(join(home, "notes/target/plan.txt"))).toBe(true);
    expect(existsSync(join(home, "notes/build/report.pdf"))).toBe(true);
  });

  it("removes nothing while there is room", () => {
    const home = computer();
    project(home, "copy");
    file(home, ".npm/_cacache/blob");
    ageEverything(home);
    expect(run(home, [], { tidyPercent: 101 }).removed).toEqual([]);
    expect(existsSync(join(home, "copy/node_modules"))).toBe(true);
  });

  it("stops removing while earlier removals still wait on a sleep", () => {
    const home = computer();
    const savedBefore = Math.trunc(Date.now() / 1000) + 3600;
    project(home, "first");
    ageEverything(home);
    expect(run(home, [], { savedBefore })).toMatchObject({ removed: ["first/node_modules"], later: true });
    const [[boot, waiting]] = JSON.parse(readFileSync(join(home, ".laterdog-disk-held"), "utf8")) as number[][];
    expect(boot).toBe(savedBefore);
    expect(waiting).toBeGreaterThan(0);

    writeFileSync(join(home, ".laterdog-disk-held"), JSON.stringify([[savedBefore, 2 ** 52]]));
    project(home, "second");
    ageEverything(home);
    expect(run(home, [], { savedBefore }).removed).toEqual([]);
    expect(run(home, [], { savedBefore: savedBefore + 1 }).removed).toEqual([]);
    expect(run(home, [], { savedBefore: savedBefore + 2 }).removed).toEqual(["second/node_modules"]);
    expect(diskNote({ percent: 60, removed: ["first/node_modules"], later: true })).toContain("slept twice");
  });

  it("never deletes through a linked folder", () => {
    const home = computer();
    const elsewhere = computer();
    file(elsewhere, "pip/blob");
    symlinkSync(elsewhere, join(home, ".cache"));
    expect(run(home).removed).toEqual([]);
    expect(existsSync(join(elsewhere, "pip/blob"))).toBe(true);
  });

  it.runIf(process.platform === "linux")("leaves a project a process is working in", async () => {
    const home = computer();
    project(home, "served");
    file(home, "served/packages/cli/package.json", "{}");
    file(home, "served/packages/cli/pnpm-lock.yaml", "");
    file(home, "served/packages/cli/node_modules/a/index.js");
    ageEverything(home);
    const server = spawn("sleep", ["30"], { cwd: join(home, "served/src") });
    try {
      await new Promise((ready) => server.once("spawn", ready));
      expect(run(home).removed).toEqual([]);
    } finally {
      server.kill();
    }
  });

  it("frees copies used minutes ago once the disk is nearly full", () => {
    const home = computer();
    const copies = ["one", "two", "three", "four", "five", "six", "seven"];
    for (const copy of copies) project(home, copy);
    ageEverything(home, 10);
    project(home, "just-installed");

    expect(run(home, [], { warnPercent: 101 }).removed).toEqual([]);
    expect([...run(home, [], { warnPercent: 0 }).removed].sort()).toEqual(copies.map((copy) => `${copy}/node_modules`).sort());
    expect(existsSync(join(home, "just-installed/node_modules"))).toBe(true);
    expect(existsSync(join(home, "one/src/page.ts"))).toBe(true);
  });

  it("covers checkouts in hidden folders and ignored build output, and nothing else hidden", () => {
    const home = computer();
    project(home, ".worktrees/fix");
    file(home, ".worktrees/fix/.gitignore", "node_modules\n");
    git(join(home, ".worktrees/fix"), "init", "-q");
    project(home, ".tool/plugin");
    project(home, "app");
    file(home, "app/package.json", JSON.stringify({ scripts: { build: "vite build" } }));
    file(home, "app/.gitignore", "node_modules\ndist\n");
    file(home, "app/dist/bundle.js");
    git(join(home, "app"), "init", "-q");
    project(home, "shipped");
    file(home, "shipped/package.json", JSON.stringify({ scripts: { build: "vite build" } }));
    file(home, "shipped/dist/only-copy.js");
    git(join(home, "shipped"), "init", "-q");
    ageEverything(home);

    const { removed } = run(home);

    expect(removed).toContain(".worktrees/fix/node_modules");
    expect(removed).toContain("app/dist");
    expect(existsSync(join(home, ".tool/plugin/node_modules"))).toBe(true);
    expect(existsSync(join(home, "shipped/dist/only-copy.js"))).toBe(true);
  });

  it("removes package stores and download caches, but not a store that installs link into", () => {
    const home = computer();
    file(home, ".local/share/pnpm/store/v11/files/aa/blob");
    file(home, ".cache/pnpm/metadata/react.json");
    file(home, ".cache/ms-playwright/chromium/chrome");
    const linked = computer();
    file(linked, ".local/share/pnpm/store/v11/links/react/index.js");

    expect(run(home, [], { warnPercent: 101 }).removed).toEqual([".cache/pnpm", ".local/share/pnpm/store"]);
    expect(run(home, [], { warnPercent: 0 }).removed).toEqual([".cache/ms-playwright"]);
    expect(run(linked).removed).toEqual([]);
  });

  it.runIf(process.platform === "linux")("leaves what a process elsewhere has open", async () => {
    const home = computer();
    project(home, "served");
    file(home, ".cache/pip/wheel");
    ageEverything(home);
    const server = spawn("sleep", ["30"], { stdio: ["ignore", openSync(join(home, "served/node_modules/react/index.js"), "r"), openSync(join(home, ".cache/pip/wheel"), "r")] });
    try {
      await new Promise((ready) => server.once("spawn", ready));
      expect(run(home, [], { warnPercent: 0 }).removed).toEqual([]);
    } finally {
      server.kill();
    }
  });

  const copies = ["one", "two", "three", "four", "five", "six", "seven"];
  const linux = process.platform === "linux";
  const node = () => process.execPath;

  it("leaves caches that are marked, tracked or hold a repository", () => {
    const caches = [".cache/pnpm/notes", ".local/share/pnpm/store/v11/notes"];
    const stocked = () => {
      const home = computer();
      for (const path of caches) file(home, path);
      return home;
    };
    const marked = stocked();
    file(marked, ".laterdog-keep", "");
    expect(run(marked).removed).toEqual([]);
    const inside = stocked();
    file(inside, ".cache/.laterdog-keep", "");
    file(inside, ".local/share/pnpm/store/v11/deep/.laterdog-keep", "");
    expect(run(inside).removed).toEqual([]);
    const versioned = stocked();
    git(versioned, "init", "-q");
    git(versioned, "add", "-f", ...caches);
    expect(run(versioned).removed).toEqual([]);
    const cloned = stocked();
    for (const path of [".cache/pnpm", ".local/share/pnpm/store"]) git(join(cloned, path), "init", "-q");
    expect(run(cloned).removed).toEqual([]);
  });

  it("keeps untracked files git does not ignore", () => {
    const home = computer();
    project(home, ".worktrees/app");
    file(home, ".worktrees/app/.gitignore", "node_modules\n");
    file(home, ".worktrees/app/.next/notes.md");
    git(join(home, ".worktrees/app"), "init", "-q");
    ageEverything(home);
    expect(run(home).removed).toEqual([".worktrees/app/node_modules"]);
    expect(existsSync(join(home, ".worktrees/app/.next/notes.md"))).toBe(true);
  });

  it("keeps a store that node_modules links point into", () => {
    const home = computer();
    file(home, ".local/share/pnpm/store/v11/files/react/index.js");
    file(home, "work/.pnpm-store/v11/files/vue/index.js");
    project(home, "app");
    symlinkSync(join(home, ".local/share/pnpm/store/v11/files/react"), join(home, "app/node_modules/linked"));
    symlinkSync(join(home, "work/.pnpm-store/v11/files/vue"), join(home, "app/node_modules/vue"));
    file(home, "app/.laterdog-keep", "");
    expect(run(home).removed).toEqual([]);
  });

  it("frees just-installed copies only when the disk is critically full", () => {
    const home = computer();
    for (const copy of [...copies, "running-now"]) project(home, copy);
    expect(run(home, ["running-now"], { warnPercent: 0 }).removed).toEqual([]);
    const { removed } = run(home, ["running-now"], { warnPercent: 0, fullPercent: 0 });
    expect([...removed].sort()).toEqual(copies.map((copy) => `${copy}/node_modules`).sort());
  });

  it("removes recently used copies whose space is already saved", () => {
    const home = computer();
    for (const copy of copies) project(home, copy);
    ageEverything(home, 10);
    const savedBefore = Math.trunc(Date.now() / 1000) + 3600;
    const report = run(home, [], { savedBefore, warnPercent: 0 });
    expect(report.removed).toHaveLength(copies.length);
    expect(report.later).toBe(true);
  });

  it("keeps a folder holding a keep marker or a repository of its own", () => {
    const home = computer();
    project(home, "marked");
    file(home, "marked/node_modules/react/.laterdog-keep", "");
    project(home, "edited");
    git(join(home, "edited/node_modules/react"), "init", "-q");
    project(home, "marked-by-folder");
    mkdirSync(join(home, "marked-by-folder/.laterdog-keep"));
    ageEverything(home);
    expect(run(home).removed).toEqual([]);
  });

  it("does not write through a linked record, and survives a broken one", () => {
    const home = computer();
    const elsewhere = computer();
    file(elsewhere, "notes", "precious");
    symlinkSync(join(elsewhere, "notes"), join(home, ".laterdog-disk-held"));
    run(home);
    expect(readFileSync(join(elsewhere, "notes"), "utf8")).toBe("precious");
    for (const broken of ["[[0,1e400]]", "[[0,-5]]", "{}", "nonsense"]) {
      writeFileSync(join(home, ".laterdog-disk-held"), broken);
      run(home);
    }
  });

  it.runIf(linux)("leaves a project a process names by a relative path", async () => {
    const home = computer();
    project(home, "app");
    file(home, "app/node_modules/pkg/worker.js", "setTimeout(() => {}, 30000)");
    ageEverything(home);
    const worker = spawn(node(), ["app/node_modules/pkg/worker.js"], { cwd: home });
    try {
      await new Promise((ready) => worker.once("spawn", ready));
      expect(run(home).removed).toEqual([]);
    } finally {
      worker.kill();
    }
  });

  it.runIf(linux)("keeps the store only while pnpm could be writing to it", async () => {
    const home = computer();
    file(home, ".local/share/pnpm/store/v11/files/aa/blob");
    const bin = computer();
    file(bin, "pnpm.cjs", "setTimeout(() => {}, 30000)");
    const during = async (command: string) => {
      const pnpm = spawn(node(), [join(bin, "pnpm.cjs"), command], { cwd: bin });
      try {
        await new Promise((ready) => pnpm.once("spawn", ready));
        return run(home).removed;
      } finally {
        pnpm.kill();
      }
    };
    expect(await during("install")).toEqual([]);
    expect(await during("test")).toEqual([".local/share/pnpm/store"]);
  });

  it("says what was removed and warns only when nearly full", () => {
    expect(diskNote({ percent: 60, removed: ["copy/node_modules"] })).toContain("copy/node_modules");
    expect(diskNote({ percent: 60, removed: ["copy/node_modules"] })).not.toContain("% full");
    expect(diskNote({ percent: 91, removed: [] })).toContain("91% full");
    expect(readDiskReport("no report here")).toBeNull();
  });
});
