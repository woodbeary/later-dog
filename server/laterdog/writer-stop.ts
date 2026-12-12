import { readdirSync, readFileSync, readlinkSync } from "node:fs";
import { basename, relative, sep } from "node:path";
import type { HomeSpace, SpaceLevel } from "./disk-budget.ts";
import { homeAncestors, markIn } from "./home-processes.ts";
import { isEngineProcess, programOf, workspaceThread } from "./process-reaper.ts";
import { quotaWords, sizeWords } from "./space-checks.ts";
import { consumedSince } from "./space-watch.ts";

export const WRITER_SAMPLE_MS = 2_000;
export const WRITER_LOOK_MS = 10_000;
export const WRITER_QUICK_LOOK_MS = WRITER_SAMPLE_MS;
export const WRITER_STOP_MIN_BYTES = 8 * 1024 * 1024;
export const WRITER_STOP_GRACE_MS = 3_000;
const BASELINE_MAX_AGE_MS = 60_000;

const ENGINE_NAMES: ReadonlySet<string> = new Set([
  "claude", "codex", "opencode", "cursor-agent", "grok", "cloudchamber", "gemini", "agy", "pi", "kimi", "kimi-cli", "kimi_cli",
  "antigravity", "agy_acp_server", "localharness_external",
]);
const ENGINE_PREFIXES: readonly string[] = ["claude-", "codex-", "gemini-", "kimi-", "grok-", "cursor-", "opencode-", "agy_", "language_server"];
const ENGINE_PATHS: readonly string[] = ["/@anthropic-ai/", "/@openai/codex", "/@google/gemini-cli", "/gemini-cli/", "/antigravity-acp/", "/kimi-cli", "/kimi_cli", "/pi-coding-agent"];
const PYTHON = /^python[\d.]*$/;

export interface WriterProcess {
  pid: number;
  ppid: number;
  group: number;
  started: number;
  uid: number | null;
  argv: string;
  cwd: string;
  mark: string | null;
  written: number | null;
}

export interface WriterJob {
  root: WriterProcess;
  pids: number[];
  threadId: string;
  writtenBytes: number;
}

export interface WriterStopped {
  job: WriterJob;
  overQuota: boolean;
  line: string;
}

export function ioWritten(io: string): number | null {
  const written = Number(/^write_bytes:\s+(\d+)/m.exec(io)?.[1]);
  if (!Number.isFinite(written)) return null;
  const cancelled = Number(/^cancelled_write_bytes:\s+(\d+)/m.exec(io)?.[1] ?? 0);
  return Math.max(0, written - (Number.isFinite(cancelled) ? cancelled : 0));
}

export function uidIn(status: string): number | null {
  const uid = Number(/^Uid:\s+(\d+)/m.exec(status)?.[1]);
  return Number.isFinite(uid) ? uid : null;
}

function text(path: string): string | null {
  try { return readFileSync(path, "utf8"); } catch { return null; }
}

export function readWriterProcess(pid: number, ownUid: number | null, procDir = "/proc"): WriterProcess | null {
  const stat = text(`${procDir}/${pid}/stat`);
  if (stat === null) return null;
  const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  if (fields[0] === "Z" || fields[0] === "X") return null;
  const uid = uidIn(text(`${procDir}/${pid}/status`) ?? "");
  const argv = (text(`${procDir}/${pid}/cmdline`) ?? "").replace(/\0/g, " ").trim();
  const mine = ownUid === null || uid === ownUid;
  let cwd = "";
  if (mine) {
    try { cwd = readlinkSync(`${procDir}/${pid}/cwd`); } catch {}
  }
  return {
    pid,
    ppid: Number(fields[1]),
    group: Number(fields[2]),
    started: Number(fields[19]),
    uid,
    argv,
    cwd,
    mark: mine ? markIn(text(`${procDir}/${pid}/environ`) ?? "") : null,
    written: mine ? ioWritten(text(`${procDir}/${pid}/io`) ?? "") : null,
  };
}

export function readWriterProcesses(ownUid: number | null, procDir = "/proc"): WriterProcess[] {
  let names: string[] = [];
  try { names = readdirSync(procDir); } catch { return []; }
  return names.filter((name) => /^\d+$/.test(name)).flatMap((name) => readWriterProcess(Number(name), ownUid, procDir) ?? []);
}

function programName(argv: string): string {
  const words = argv.trim().split(/\s+/);
  const first = basename(words[0] ?? "");
  let program = programOf(argv);
  if (PYTHON.test(first)) {
    const module = words.indexOf("-m");
    program = module > 0 ? words[module + 1] ?? first : words.slice(1).find((word) => !word.startsWith("-")) ?? first;
  }
  return basename(program).replace(/\.(?:exe|par|[cm]?js|ts|py)$/, "");
}

export function looksLikeEngine(argv: string): boolean {
  if (isEngineProcess(argv)) return true;
  const name = programName(argv);
  if (ENGINE_NAMES.has(name) || ENGINE_PREFIXES.some((prefix) => name.startsWith(prefix))) return true;
  return ENGINE_PATHS.some((fragment) => argv.includes(fragment));
}

export interface WriterScene {
  self: number;
  uid: number | null;
  roots: readonly string[];
  tempRoot: string;
}

export function chatOfProcess(proc: Pick<WriterProcess, "mark" | "cwd">, scene: Pick<WriterScene, "roots" | "tempRoot">): string | null {
  if (proc.mark) return proc.mark;
  if (!proc.cwd) return null;
  const owned = workspaceThread(proc.cwd, scene.roots);
  if (owned) return owned.threadId;
  const inside = relative(scene.tempRoot, proc.cwd);
  if (!inside || inside.startsWith("..") || inside.startsWith(sep)) return null;
  return inside.split(sep)[0] || null;
}

export function writerJobs(all: readonly WriterProcess[], written: ReadonlyMap<number, number>, scene: WriterScene): WriterJob[] {
  const byPid = new Map(all.map((proc) => [proc.pid, proc]));
  const ancestry = homeAncestors(scene.self, all);
  const kept = (proc: WriterProcess | undefined): boolean => !proc
    || ancestry.has(proc.pid)
    || proc.ppid === scene.self
    || (scene.uid !== null && proc.uid !== scene.uid)
    || looksLikeEngine(proc.argv);
  const engine = (proc: WriterProcess) => !ancestry.has(proc.pid) && looksLikeEngine(proc.argv);
  const startedByDog = (root: WriterProcess) => {
    if (root.ppid <= 1) return true;
    const parent = byPid.get(root.ppid);
    return parent !== undefined && (engine(parent) || (root.mark !== null && !ancestry.has(parent.pid)));
  };
  const jobs = new Map<number, WriterJob>();
  for (const proc of all) {
    if (kept(proc)) continue;
    let root = proc;
    for (let parent = byPid.get(root.ppid); parent && !kept(parent); parent = byPid.get(root.ppid)) root = parent;
    if (!startedByDog(root)) continue;
    const threadId = chatOfProcess(root, scene) ?? chatOfProcess(proc, scene);
    if (!threadId) continue;
    const job = jobs.get(root.pid) ?? { root, pids: [], threadId, writtenBytes: 0 };
    job.pids.push(proc.pid);
    job.writtenBytes += written.get(proc.pid) ?? 0;
    jobs.set(root.pid, job);
  }
  return [...jobs.values()].sort((a, b) => b.writtenBytes - a.writtenBytes);
}

export function stopLine(job: WriterJob, seconds: number, overQuota: { chatBytes: number; quotaBytes: number } | null, computers: boolean): string {
  const command = job.root.argv.replace(/\s+/g, " ").slice(0, 160);
  const others = job.pids.length - 1;
  const why = overQuota
    ? `the home's disk is nearly full and ${quotaWords(overQuota.chatBytes, overQuota.quotaBytes)}`
    : "the home's disk is nearly full and it was writing the most";
  const next = computers
    ? "Run work that writes large files on your own cloud computer with run_on_computer, or remove what this chat no longer needs before running it again."
    : "Remove what this chat no longer needs before running it again.";
  return `later.dog stopped "${command}" (pid ${job.root.pid}${others ? ` and ${others} more` : ""}): ${why}, ${sizeWords(job.writtenBytes)} in the last ${seconds} s. ${next}`;
}

export interface WriterStopDeps {
  space(): HomeSpace | null;
  processes?: () => WriterProcess[];
  chatBytes?: (threadId: string) => number | null;
  computers?: () => boolean;
  signal?: (pid: number, signal: NodeJS.Signals | 0) => boolean;
  stopped?: (stop: WriterStopped) => void;
  log?: (line: string) => void;
  roots: readonly string[];
  tempRoot: string;
  self?: number;
  uid?: number | null;
  now?: () => number;
  later?: (run: () => void, ms: number) => void;
  lookMs?: number;
  quickLookMs?: number;
  graceMs?: number;
  minBytes?: number;
}

function sendSignal(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(pid, signal);
    return true;
  } catch {
    return false;
  }
}

const processKey = (proc: Pick<WriterProcess, "pid" | "started">) => `${proc.pid}:${proc.started}`;

export function wholeGroup(job: WriterJob, all: readonly WriterProcess[]): number | null {
  const leader = job.root.pid;
  if (job.root.group !== leader) return null;
  return all.every((proc) => proc.group !== leader || job.pids.includes(proc.pid)) ? leader : null;
}

export function writerStop(deps: WriterStopDeps) {
  const now = deps.now ?? Date.now;
  const self = deps.self ?? process.pid;
  const uid = deps.uid === undefined ? process.getuid?.() ?? null : deps.uid;
  const processes = deps.processes ?? (() => readWriterProcesses(uid));
  const signal = deps.signal ?? sendSignal;
  const log = deps.log ?? ((line: string) => console.warn(line));
  const later = deps.later ?? ((run: () => void, ms: number) => { setTimeout(run, ms).unref(); });
  const lookMs = deps.lookMs ?? WRITER_LOOK_MS;
  const quickLookMs = deps.quickLookMs ?? WRITER_QUICK_LOOK_MS;
  const graceMs = deps.graceMs ?? WRITER_STOP_GRACE_MS;
  const minBytes = deps.minBytes ?? WRITER_STOP_MIN_BYTES;
  const scene: WriterScene = { self, uid, roots: deps.roots, tempRoot: deps.tempRoot };
  let samples = new Map<string, number>();
  let lookedAt: number | null = null;
  let freeMark: number | null = null;
  let levelSeen: SpaceLevel | null = null;
  let lookSoon = false;
  const stoppedRoots = new Set<string>();

  const stop = (job: WriterJob, all: readonly WriterProcess[]) => {
    const group = wholeGroup(job, all);
    const targets = group === null ? job.pids : [-group];
    for (const pid of targets) signal(pid, "SIGTERM");
    later(() => { for (const pid of targets) if (signal(pid, 0)) signal(pid, "SIGKILL"); }, graceMs);
  };

  return {
    check(): WriterStopped | null {
      const space = deps.space();
      if (!space || space.level === "room") {
        samples = new Map();
        lookedAt = null;
        freeMark = null;
        levelSeen = null;
        lookSoon = false;
        return null;
      }
      const at = now();
      const becameFull = space.level === "full" && levelSeen !== "full";
      levelSeen = space.level;
      const wait = becameFull ? 0 : lookSoon && space.level === "full" ? quickLookMs : lookMs;
      if (lookedAt !== null && at - lookedAt < wait) return null;
      const all = processes();
      const fresh = lookedAt !== null && at - lookedAt <= BASELINE_MAX_AGE_MS;
      const seconds = lookedAt === null ? 0 : Math.max(1, Math.round((at - lookedAt) / 1000));
      const consumed = fresh && freeMark !== null ? consumedSince(freeMark, space) : 0;
      const next = new Map<string, number>();
      const written = new Map<number, number>();
      for (const proc of all) {
        if (proc.written === null) continue;
        const key = processKey(proc);
        next.set(key, proc.written);
        const before = samples.get(key);
        if (fresh) written.set(proc.pid, Math.max(0, proc.written - (before ?? 0)));
      }
      samples = next;
      lookedAt = at;
      lookSoon = space.level === "full" && !fresh;
      freeMark = space.freeBytes + space.saveCopyBytes;
      const living = new Set(all.map(processKey));
      for (const key of stoppedRoots) if (!living.has(key)) stoppedRoots.delete(key);
      if (space.level !== "full" || !fresh || consumed < minBytes) return null;
      const writing = writerJobs(all, written, scene).filter((job) => job.writtenBytes >= minBytes && !stoppedRoots.has(processKey(job.root)));
      if (!writing.length) return null;
      const quotaOf = (job: WriterJob) => {
        const chatBytes = deps.chatBytes?.(job.threadId) ?? null;
        return chatBytes !== null && chatBytes >= space.quotaBytes ? { chatBytes, quotaBytes: space.quotaBytes } : null;
      };
      const overQuota = writing.find((job) => quotaOf(job) !== null);
      const job = overQuota ?? writing[0]!;
      const quota = overQuota ? quotaOf(overQuota) : null;
      stoppedRoots.add(processKey(job.root));
      stop(job, all);
      const stopped: WriterStopped = { job, overQuota: quota !== null, line: stopLine(job, seconds, quota, deps.computers?.() ?? false) };
      log(`laterdog home: ${stopped.line}`);
      deps.stopped?.(stopped);
      return stopped;
    },
  };
}

export function startWriterStop(deps: WriterStopDeps, everyMs = WRITER_SAMPLE_MS): () => void {
  const guard = writerStop(deps);
  const timer = setInterval(() => {
    try { guard.check(); } catch (error) { (deps.log ?? console.warn)(`laterdog home: the writer check failed: ${error instanceof Error ? error.message : String(error)}`); }
  }, everyMs);
  timer.unref();
  return () => clearInterval(timer);
}
