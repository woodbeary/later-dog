import { readdirSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { execFile, spawnSync } from "node:child_process";
import { openPaths } from "./home-processes.ts";
import { buildOutputProject, findBuildOutput, sizeOf } from "./janitor.ts";
import { isEngineProcess, readProcesses, type ProcessInfo } from "./process-reaper.ts";

export const REBUILT_CACHES = [".npm/_cacache", ".cache/pip", ".cache/uv", ".cache/node-gyp", ".cache/yarn", ".cache/go-build", ".cache/next-swc", ".bun/install/cache"];
export const PNPM_STORE = ".local/share/pnpm";
const FETCHER = /^(?:npx|pnpx|bunx|uvx)$/;
const FETCH_VERBS = new Set(["dlx", "x"]);
const NODE_MANAGER = /^(?:pnpm|npm|yarn|bun)(?:\.[cm]?js)?$|^npm-cli\.js$/;
const NODE_INSTALLS = new Set(["install", "i", "add", "ci", "update", "up", "upgrade", "rebuild", "import"]);
const PIP = /^pip(?:3(?:\.\d+)?)?$/;
const PIP_INSTALLS = new Set(["install", "download", "wheel"]);
const UV_INSTALLS = new Set(["sync", "add", "lock"]);
const FLAGS_WITH_VALUE = new Set(["--filter", "-F", "-C", "--dir", "--prefix", "--cwd", "--workspace", "--registry", "--store-dir", "--loglevel", "--reporter", "--python", "--directory", "--project"]);

function verbsAfter(words: readonly string[], from: number): string[] {
  const verbs: string[] = [];
  for (let at = from; at < words.length && verbs.length < 2; at += 1) {
    const word = words[at]!;
    if (word === "--" || word === "&&" || word === ";" || word === "|") break;
    if (FLAGS_WITH_VALUE.has(word)) {
      at += 1;
      continue;
    }
    if (!word.startsWith("-")) verbs.push(word);
  }
  return verbs;
}

export function installs(argv: string): boolean {
  const words = argv.trim().split(/\s+/).filter(Boolean);
  return words.some((word, at) => {
    const name = basename(word);
    const [verb, next] = verbsAfter(words, at + 1);
    if (NODE_MANAGER.test(name)) return verb === undefined ? name.startsWith("yarn") : NODE_INSTALLS.has(verb);
    if (PIP.test(name)) return verb !== undefined && PIP_INSTALLS.has(verb);
    if (name === "uv") return verb !== undefined && (UV_INSTALLS.has(verb) || (verb === "pip" && next === "install") || (verb === "tool" && next === "install"));
    return false;
  });
}

export function fetchesPackages(argv: string): boolean {
  const words = argv.trim().split(/\s+/).filter(Boolean);
  return words.some((word, at) => {
    const name = basename(word);
    if (FETCHER.test(name)) return true;
    if (!NODE_MANAGER.test(name)) return false;
    const [verb] = verbsAfter(words, at + 1);
    return verb !== undefined && (FETCH_VERBS.has(verb) || (name.startsWith("npm") && verb === "exec"));
  });
}

export interface SpaceMakerDeps {
  home: string;
  workspacesDir: string;
  remotePaths?: readonly string[];
  busyDirs: readonly string[];
  processes?: () => ProcessInfo[];
  openPaths?: (pid: number) => string[];
}

type CacheUsers = Pick<SpaceMakerDeps, "home" | "processes" | "openPaths">;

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

function fetchingIntoCaches(deps: CacheUsers, proc: ProcessInfo): boolean {
  if (!fetchesPackages(proc.argv)) return false;
  const roots = [...REBUILT_CACHES, PNPM_STORE].map((cache) => join(deps.home, cache));
  return (deps.openPaths ?? openPaths)(proc.pid).some((path) => roots.some((root) => within(path, root)));
}

export function installing(deps: CacheUsers, live: readonly ProcessInfo[]): boolean {
  return live.some((proc) => installs(proc.argv) || fetchingIntoCaches(deps, proc));
}

export function cacheRunning(cache: string, live: readonly ProcessInfo[]): boolean {
  return live.some((proc) => within(proc.cwd, cache) || proc.argv.includes(`${cache}/`));
}

function clearRebuiltCaches(deps: CacheUsers, live: readonly ProcessInfo[]): { freed: number; cleared: string[] } {
  const { clear, result } = clearer();
  if (installing(deps, live)) return result();
  for (const cache of REBUILT_CACHES) {
    const path = join(deps.home, cache);
    if (!cacheRunning(path, live)) clear(path);
  }
  return result();
}

export function pruneCaches(deps: CacheUsers & { pruneStore?: () => void }, live = liveWork(deps)): { freed: number; cleared: string[] } | null {
  if (installing(deps, live)) return null;
  const caches = clearRebuiltCaches(deps, live);
  const storeDir = join(deps.home, PNPM_STORE);
  const before = sizeOf(storeDir);
  try { (deps.pruneStore ?? (() => pnpmStorePrune(deps.home)))(); } catch {}
  return { freed: caches.freed + Math.max(0, before - sizeOf(storeDir)), cleared: caches.cleared };
}

export const STORE_PRUNE_TIMEOUT_MS = 120_000;

export function pruneCachesInBackground(deps: CacheUsers & { pruneStore?: (done: () => void) => void }, done: (cleared: number) => void = () => {}, live = liveWork(deps)): { freed: number; cleared: string[] } | null {
  if (installing(deps, live)) return null;
  const caches = clearRebuiltCaches(deps, live);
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
  const caches = clearRebuiltCaches(deps, live);
  return { freed: output.freed + caches.freed, cleared: [...output.cleared, ...caches.cleared] };
}
