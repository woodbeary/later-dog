import { spawn, spawnSync } from "node:child_process";
import { existsSync, lutimesSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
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

function ageEverything(folder: string) {
  const old = new Date(Date.now() - 24 * 60 * 60_000);
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) ageEverything(path);
    lutimesSync(path, old, old);
  }
  lutimesSync(folder, old, old);
}

function git(cwd: string, ...args: string[]) {
  const done = spawnSync("git", ["-c", "user.email=dog@example.com", "-c", "user.name=dog", ...args], { cwd, encoding: "utf8" });
  expect(done.status, done.stderr).toBe(0);
}

function run(home: string, keep: string[] = [], limits: Partial<DiskLimits> = {}) {
  const done = spawnSync("bash", ["-c", computerDiskScript(keep, { ...DISK_LIMITS, tidyPercent: 0, ...limits })], { cwd: home, env: { ...process.env, HOME: home }, encoding: "utf8" });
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

  it("says what was removed and warns only when nearly full", () => {
    expect(diskNote({ percent: 60, removed: ["copy/node_modules"] })).toContain("copy/node_modules");
    expect(diskNote({ percent: 60, removed: ["copy/node_modules"] })).not.toContain("% full");
    expect(diskNote({ percent: 91, removed: [] })).toContain("91% full");
    expect(readDiskReport("no report here")).toBeNull();
  });
});
