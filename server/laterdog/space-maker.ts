import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { execFile, spawnSync } from "node:child_process";
import { buildOutputProject, findBuildOutput, sizeOf } from "./janitor.ts";
import { isEngineProcess, readProcesses, type ProcessInfo } from "./process-reaper.ts";

export const REBUILT_CACHES = [".npm/_cacache", ".cache/pip", ".cache/uv", ".cache/node-gyp", ".cache/yarn", ".cache/go-build", ".cache/next-swc", ".bun/install/cache"];
const INSTALLER = /(?:^|[\s/])(?:pnpm|npm|npx|yarn|bun|pip3?|uv)(?:\s|$)/;

export interface SpaceMakerDeps {
  home: string;
  workspacesDir: string;
  remotePaths?: readonly string[];
  busyDirs: readonly string[];
  processes?: () => ProcessInfo[];
}

const within = (path: string, dir: string) => path === dir || path.startsWith(`${dir}/`);

export function inUse(buildDir: string, busyDirs: readonly string[], live: readonly ProcessInfo[]): boolean {
  const project = buildOutputProject(buildDir);
  if (busyDirs.some((dir) => within(buildDir, dir))) return true;
  return live.some((proc) => within(proc.cwd, project) || proc.argv.includes(project));
}

export function rebuildableOutput(home: string, workspacesDir: string, remotePaths: readonly string[] = []): string[] {
  let names: string[] = [];
  try { names = readdirSync(home); } catch {}
  const roots = names.filter((name) => !name.startsWith(".")).map((name) => join(home, name));
  return roots.flatMap((root) => findBuildOutput(root, 7, remotePaths)).filter((path) => !within(path, workspacesDir));
}

function pnpmStorePrune(home: string): void {
  spawnSync("pnpm", ["store", "prune"], { cwd: home, timeout: 120_000, stdio: "ignore", env: { ...process.env, HOME: home } });
}

function clearer() {
  const cleared: string[] = [];
  let freed = 0;
  const clear = (path: string) => {
    const bytes = sizeOf(path);
    if (!bytes) return;
    try {
      rmSync(path, { recursive: true, force: true });
      freed += bytes;
      cleared.push(path);
    } catch {}
  };
  return { clear, result: () => ({ freed, cleared }) };
}

function liveWork(deps: Pick<SpaceMakerDeps, "processes">): ProcessInfo[] {
  return (deps.processes ?? readProcesses)().filter((proc) => !isEngineProcess(proc.argv));
}

const installing = (live: readonly ProcessInfo[]) => live.some((proc) => INSTALLER.test(proc.argv));

function clearRebuiltCaches(home: string, live: readonly ProcessInfo[]): { freed: number; cleared: string[] } {
  const { clear, result } = clearer();
  if (installing(live)) return result();
  for (const cache of REBUILT_CACHES) clear(join(home, cache));
  return result();
}

export function pruneCaches(deps: Pick<SpaceMakerDeps, "home" | "processes"> & { pruneStore?: () => void }, live = liveWork(deps)): { freed: number; cleared: string[] } | null {
  if (installing(live)) return null;
  const caches = clearRebuiltCaches(deps.home, live);
  const storeDir = join(deps.home, ".local/share/pnpm");
  const before = sizeOf(storeDir);
  try { (deps.pruneStore ?? (() => pnpmStorePrune(deps.home)))(); } catch {}
  return { freed: caches.freed + Math.max(0, before - sizeOf(storeDir)), cleared: caches.cleared };
}

export const STORE_PRUNE_TIMEOUT_MS = 120_000;

export function pruneCachesInBackground(deps: Pick<SpaceMakerDeps, "home" | "processes"> & { pruneStore?: (done: () => void) => void }, done: (cleared: number) => void = () => {}, live = liveWork(deps)): { freed: number; cleared: string[] } | null {
  if (installing(live)) return null;
  const caches = clearRebuiltCaches(deps.home, live);
  const prune = deps.pruneStore ?? ((finished: () => void) => {
    execFile("pnpm", ["store", "prune"], { cwd: deps.home, timeout: STORE_PRUNE_TIMEOUT_MS, env: { ...process.env, HOME: deps.home } }, () => finished());
  });
  try { prune(() => done(caches.freed)); } catch { done(caches.freed); }
  return caches;
}

export function makeSpace(deps: SpaceMakerDeps): { freed: number; cleared: string[] } {
  const live = liveWork(deps);
  const { clear, result } = clearer();
  for (const path of rebuildableOutput(deps.home, deps.workspacesDir, deps.remotePaths)) if (!inUse(path, deps.busyDirs, live)) clear(path);
  const output = result();
  const caches = clearRebuiltCaches(deps.home, live);
  return { freed: output.freed + caches.freed, cleared: [...output.cleared, ...caches.cleared] };
}
