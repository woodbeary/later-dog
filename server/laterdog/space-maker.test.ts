import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildOutputProject } from "./janitor.ts";
import { cacheRunning, fetchesPackages, installs, inUse, makeSpace, PNPM_STORE, pruneCaches } from "./space-maker.ts";

function fill(path: string, bytes = 64 * 1024) {
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, "blob"), Buffer.alloc(bytes, 1));
}

function homeWithWork() {
  const home = mkdtempSync(join(tmpdir(), "space-maker-"));
  const workspaces = join(home, ".laterdog/task-workspaces");
  fill(join(home, "site/node_modules/react"));
  fill(join(home, "site/.next/cache"));
  fill(join(home, "reflow/app/node_modules/vite"));
  fill(join(workspaces, "dog/idle/repo/node_modules/a"));
  fill(join(workspaces, "dog/busy/repo/node_modules/b"));
  fill(join(home, ".npm/_cacache/content"));
  fill(join(home, ".cache/pip/http"));
  fill(join(home, ".cache/ms-playwright/chromium"));
  fill(join(home, ".claude/projects/chat"));
  writeFileSync(join(home, "site/page.tsx"), "export default 1");
  return { home, workspaces };
}

const proc = (cwd: string, argv: string) => ({ pid: 9, ppid: 1, cwd, argv });

describe("making space on a full Cloud home", () => {
  it("clears the person's rebuildable folders and package caches nobody is using, and keeps everything a dog made", () => {
    const { home, workspaces } = homeWithWork();
    const run = makeSpace({
      home,
      workspacesDir: workspaces,
      busyDirs: [join(workspaces, "dog/busy")],
      processes: () => [proc(join(home, "reflow/app"), "node vite"), proc(join(workspaces, "dog/idle"), "/usr/local/bin/claude --resume x")],
    });
    expect(run.cleared.map((path) => path.slice(home.length + 1)).sort()).toEqual([
      ".cache/pip",
      ".npm/_cacache",
      "site/.next",
      "site/node_modules",
    ]);
    expect(run.freed).toBeGreaterThan(0);
    for (const kept of ["reflow/app/node_modules", ".laterdog/task-workspaces/dog/busy/repo/node_modules", ".cache/ms-playwright", ".claude/projects/chat", "site/page.tsx"]) expect(existsSync(join(home, kept))).toBe(true);
  });

  it("leaves every chat's work folder and the package store to the disk ladder, even in a chat with no turn running", () => {
    const home = mkdtempSync(join(tmpdir(), "space-maker-"));
    const workspaces = join(home, "work");
    fill(join(workspaces, "dog/chat/app/node_modules/x"));
    fill(join(workspaces, "dog/chat/app/.next/cache"));
    fill(join(home, ".local/share/pnpm/store"));
    const run = makeSpace({ home, workspacesDir: workspaces, busyDirs: [], processes: () => [proc(join(workspaces, "dog/chat"), "claude --output-format stream-json")] });
    expect(run.cleared).toEqual([]);
    for (const kept of ["work/dog/chat/app/node_modules", "work/dog/chat/app/.next", ".local/share/pnpm/store"]) expect(existsSync(join(home, kept))).toBe(true);
  });

  it("says the store prune did not run while an install was running", () => {
    const { home } = homeWithWork();
    let pruned = false;
    expect(pruneCaches({ home, processes: () => [proc(join(home, "elsewhere"), "pnpm install")], pruneStore: () => { pruned = true; } })).toBeNull();
    expect(pruned).toBe(false);
    expect(pruneCaches({ home, processes: () => [], pruneStore: () => { pruned = true; } })).not.toBeNull();
    expect(pruned).toBe(true);
  });

  it("counts only package installs as installs, not a dev server or a tool run through the package manager", () => {
    for (const argv of [
      "pnpm install", "pnpm i --frozen-lockfile", "/usr/bin/node /usr/lib/node_modules/pnpm/bin/pnpm.cjs add react", "npm ci", "npm install -g typescript",
      "node /usr/lib/node_modules/npm/bin/npm-cli.js install", "yarn", "yarn add zod", "bun install", "pnpm --filter web install", "pnpm -C app install",
      "pip install torch", "python3 -m pip install -r requirements.txt", "pip3.12 download wheel", "uv sync", "uv pip install ruff", "uv tool install black",
    ]) expect(installs(argv), argv).toBe(true);
    for (const argv of [
      "pnpm dev", "pnpm run build", "npm run dev", "npx some-mcp", "pnpm exec vitest", "yarn dev", "bun run start", "pnpm -p install-helper",
      "node server.js", "pip list", "pip show torch", "uv run pytest", "python3 install.py", "pnpm --filter install dev", "",
    ]) expect(installs(argv), argv).toBe(false);
  });

  it("prunes caches while a dev server or a tool run through the package manager is running", () => {
    const { home } = homeWithWork();
    let pruned = false;
    expect(pruneCaches({ home, processes: () => [proc(join(home, "app"), "pnpm dev"), proc(home, "npx some-mcp")], openPaths: () => [join(home, "app/server.log")], pruneStore: () => { pruned = true; } })).not.toBeNull();
    expect(pruned).toBe(true);
  });

  it("names the commands that fetch packages to run them", () => {
    for (const argv of ["npx some-mcp", "/usr/bin/npx -y @scope/server", "pnpm dlx create-vite", "yarn dlx serve", "bunx cowsay", "bun x cowsay", "uvx ruff", "npm exec -- prettier ."]) expect(fetchesPackages(argv), argv).toBe(true);
    for (const argv of ["pnpm exec vitest", "pnpm dev", "node server.js", "npm run build", ""]) expect(fetchesPackages(argv), argv).toBe(false);
  });

  it("leaves package caches alone while a fetched tool still has files open in them, and prunes once it is done", () => {
    const { home, workspaces } = homeWithWork();
    let open = [join(home, ".npm/_cacache/tmp/download")];
    let pruned = 0;
    const deps = { home, processes: () => [proc(home, "npx some-mcp")], openPaths: () => open, pruneStore: () => { pruned += 1; } };
    expect(pruneCaches(deps)).toBeNull();
    expect(existsSync(join(home, ".npm/_cacache/content"))).toBe(true);
    open = [join(home, PNPM_STORE, "store/v3/tmp")];
    expect(pruneCaches(deps)).toBeNull();
    expect(makeSpace({ ...deps, workspacesDir: workspaces, busyDirs: [] }).cleared.some((path) => path.endsWith(".npm/_cacache"))).toBe(false);
    open = [];
    expect(pruneCaches(deps)).not.toBeNull();
    expect(pruned).toBe(1);
    expect(existsSync(join(home, ".npm/_cacache"))).toBe(false);
  });

  it("keeps a package cache a running program was started from or works in, and clears the caches nobody runs from", () => {
    const { home, workspaces } = homeWithWork();
    const ephemeral = join(home, ".cache/uv/environments-v2/script-1a2b");
    fill(join(ephemeral, "lib/python3.12/site-packages/requests"));
    const processes = [proc(join(home, "app"), "uv run --with requests fetch.py"), proc(join(home, "app"), `${ephemeral}/bin/python fetch.py`)];
    expect(installs(processes[0]!.argv)).toBe(false);
    const run = makeSpace({ home, workspacesDir: workspaces, busyDirs: [], processes: () => processes });
    expect(existsSync(join(ephemeral, "lib/python3.12/site-packages/requests/blob"))).toBe(true);
    expect(run.cleared.some((path) => path.endsWith(".cache/uv"))).toBe(false);
    expect(run.cleared.some((path) => path.endsWith(".npm/_cacache"))).toBe(true);
    expect(cacheRunning(join(home, ".cache/uv"), [proc(join(home, ".cache/uv/archive-v0/x"), "ruff check .")])).toBe(true);
    expect(cacheRunning(join(home, ".cache/uv"), [proc(join(home, "app"), "uv run pytest")])).toBe(false);
    pruneCaches({ home, processes: () => [], pruneStore: () => {} });
    expect(existsSync(join(home, ".cache/uv"))).toBe(false);
  });

  it("leaves package caches alone while an install is running", () => {
    const { home, workspaces } = homeWithWork();
    const run = makeSpace({ home, workspacesDir: workspaces, busyDirs: [], processes: () => [proc(join(home, "elsewhere"), "pnpm install")] });
    expect(existsSync(join(home, ".npm/_cacache"))).toBe(true);
    expect(run.cleared.some((path) => path.endsWith("site/node_modules"))).toBe(true);
  });

  it("clears idle .open-next and .wrangler/tmp but keeps them while a program runs at the project root or a chat is busy", () => {
    const home = mkdtempSync(join(tmpdir(), "space-maker-"));
    const workspaces = join(home, ".laterdog/task-workspaces");
    for (const project of ["idle", "running", "named", "busy"]) {
      fill(join(home, project, ".open-next/assets"));
      fill(join(home, project, ".wrangler/tmp/dev"));
      fill(join(home, project, ".wrangler/state/v3"));
      fill(join(home, project, ".wrangler/cache"));
    }
    const run = makeSpace({
      home,
      workspacesDir: workspaces,
      busyDirs: [join(home, "busy")],
      processes: () => [proc(join(home, "running"), "node server.js"), proc(home, `node ${join(home, "named")}/x.js`)],
    });
    expect(run.cleared.map((path) => path.slice(home.length + 1)).sort()).toEqual(["idle/.open-next", "idle/.wrangler/tmp"]);
    for (const kept of ["idle/.wrangler/state/v3", "idle/.wrangler/cache", "running/.wrangler/tmp", "running/.open-next", "named/.wrangler/tmp", "busy/.wrangler/tmp", "busy/.open-next"]) expect(existsSync(join(home, kept))).toBe(true);
    expect(buildOutputProject("/p/app/.wrangler/tmp")).toBe("/p/app");
    expect(buildOutputProject("/p/app/.open-next")).toBe("/p/app");
    expect(inUse("/p/app/.wrangler/tmp", [], [proc("/p/app/src", "node dev")])).toBe(true);
    expect(inUse("/p/app/.wrangler/tmp", [], [proc("/p/other", "node dev")])).toBe(false);
  });

  it("counts a folder as in use when a busy chat owns it or a program runs in or names its project", () => {
    expect(inUse("/data/site/node_modules", [], [proc("/data/site/src", "node next dev")])).toBe(true);
    expect(inUse("/data/site/node_modules", [], [proc("/data", "node /data/site/server.js")])).toBe(true);
    expect(inUse("/data/site/node_modules", [], [proc("/data", "bash")])).toBe(false);
    expect(inUse("/w/dog/t/node_modules", ["/w/dog/t"], [])).toBe(true);
  });
});

it("leaves mounted project output untouched during local scratch cleanup", () => {
  const home = mkdtempSync(join(tmpdir(), "mounted-dog-projects-"));
  const remote = join(home, "projects", "shared");
  const local = join(home, "projects", "local", "node_modules");
  fill(join(remote, "node_modules"));
  fill(local);
  const result = makeSpace({ home, workspacesDir: join(home, ".laterdog", "task-workspaces"), remotePaths: [remote], busyDirs: [], processes: () => [] });
  expect(existsSync(join(remote, "node_modules", "blob"))).toBe(true);
  expect(existsSync(local)).toBe(false);
  expect(result.cleared).toContain(local);
});
