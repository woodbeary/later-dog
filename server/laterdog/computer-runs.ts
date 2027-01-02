import type { FolderScope } from "./work-folder-locations.ts";
import type { ComputersClient } from "./cloud-computers.ts";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, dirname, join, relative } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { bothDiskReports, computerDiskScript, readDiskReport, type DiskLimits, type DiskReport } from "./computer-disk.ts";
import type { HomeSpace } from "./disk-budget.ts";
import { neverConnected, neverRan } from "./unanswered-commands.ts";
import { BUILD_OUTPUT_DIRS, isGeneratedPath } from "./janitor.ts";
import { leftRunningProbe, takeLeftRunning, type LeftProcess } from "./left-running.ts";
import { WINDOW_LOOK_MS, leaveWhenWindowEnds, withinRunWindow } from "./run-window.ts";
import { roomToAdd, workSpaceLeft } from "./space-checks.ts";
import { UNSENT_NOTICE, UNSENT_NOTICE_SCRIPT } from "./unsent-notice.ts";
import type { VaultHandOver } from "./vault-refs.ts";

export const PART_BYTES = 12 * 1024 * 1024;
export const MAX_SEND_BYTES = 2 * 1024 * 1024 * 1024;
export const MAX_BRING_BACK_BYTES = 512 * 1024 * 1024;
export const WAIT_IN_ONE_CALL_MS = 4 * 60_000;
export const MAX_RUN_MS = 2 * 60 * 60_000;
export const UNCONFIRMED_START_MS = 3 * 60_000;
export const START_UNCONFIRMED = "start_unconfirmed";
export const refusedBeforeRunning = (status: number, code: string | undefined): boolean => code === "box_starting" || (status >= 400 && status < 500 && code !== "asleep");
export const POLL_MS = 10_000;
export const LEAST_POLL_MS = 50;

export function computerRunPollMs(env: NodeJS.ProcessEnv = process.env): number {
  const override = Number(env.LATERDOG_COMPUTER_RUN_POLL_MS);
  return override > 0 ? Math.max(LEAST_POLL_MS, override) : POLL_MS;
}
export const OUTPUT_TAIL_CHARS = 12_000;
const EXEC_MS = 110_000;
const POLL_EXEC_MS = 30_000;
const LEAST_POLL_EXEC_MS = 5_000;
const DISK_EXEC_MS = 60_000;
const NEVER_SENT: ReadonlySet<string> = new Set([".pnpm-store", ".npm"]);
const SKIPPED_NAMES: ReadonlySet<string> = new Set([...BUILD_OUTPUT_DIRS, ...NEVER_SENT, "dist", "build", "out", "coverage", "test-results", "playwright-report"]);

export const RUN_MARKER = "LATERDOG_RUN_ID";

export type RunStop = "gone" | "partial" | "alive";
export type RunLiveness = "exited" | "alive" | "dead" | "cut" | "unsure";

const BOOT_ID = "cat /proc/sys/kernel/random/boot_id 2>/dev/null || sysctl -n kern.bootsessionuuid 2>/dev/null";
const BOOT_LINE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function onAnotherBoot(boot: string | undefined, say: "cut" | "gone"): string {
  return boot && BOOT_LINE.test(boot) ? `now=$(${BOOT_ID}); if [ -n "$now" ] && [ "$now" != '${boot}' ]; then echo ${say}; exit 0; fi; ` : "";
}

function groupOf(id: string): string {
  return `pg=$(cat runs/.logs/${id}.pgid 2>/dev/null | tr -cd 0-9); if [ -n "$pg" ] && { [ "$pg" -le 1 ] || [ "$pg" = "$(ps -o pgid= -p $$ | tr -cd 0-9)" ]; }; then pg=; fi;`;
}

function survivorsOf(id: string): string {
  const lock = `"$HOME/runs/.logs/${id}.lock"`;
  return `{ if [ -d /proc/self/fd ]; then marked=" $(grep -l -a -e '${RUN_MARKER}=${id}' /proc/[0-9]*/environ 2>/dev/null | tr '\\n' ' ') "; `
    + `for p in /proc/[0-9]*; do q=\${p#/proc/}; [ "$q" = "$$" ] && continue; `
    + `case "$marked" in (*" $p/environ "*) if tr '\\0' '\\n' < "$p/environ" 2>/dev/null | grep -qx '${RUN_MARKER}=${id}'; then echo "$q"; continue; fi;; esac; `
    + `for f in "$p"/fd/*; do [ "$f" -ef ${lock} ] && { echo "$q"; break; }; done; done; `
    + `elif command -v lsof > /dev/null; then lsof -t ${lock} 2>/dev/null; else echo unsure; fi; } | sort -u | tr '\\n' ' ' | sed 's/ *$//'`;
}

export interface BoxExec {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  refused?: boolean;
}

export interface RunBox {
  stream?: () => ReturnType<ComputersClient["process"]>;
  computerId?: string;
  durableJobs?: boolean;
  exec(command: string, timeoutMs: number): Promise<BoxExec>;
  write(path: string, bytes: Uint8Array): Promise<void>;
  read(path: string): Promise<Buffer>;
}

export interface FileStamp {
  size: number;
  mtimeMs: number;
}

export type FolderStamps = Record<string, FileStamp>;

interface RemoteRunReceipt {
  at: number;
  exitCode: number;
  output: string;
}

export interface RunRecord {
  managedFolder?: FolderScope;
  computerId?: string;
  durable?: boolean;
  id: string;
  botId: string;
  key: string;
  folder: string;
  subdir: string;
  command: string;
  startedAt: number;
  sent: FolderStamps;
  reusedSetup?: boolean;
  marked?: boolean;
  boot?: string;
  unconfirmed?: boolean;
  outputs?: "remote";
  receipt?: RemoteRunReceipt;
  vault?: string[];
}

export interface RunOutcome {
  savedWorkFolder?: true;
  id: string;
  state: "finished" | "running" | "failed";
  exitCode: number | null;
  output: string;
  broughtBack: string[];
  skipped: string[];
  sentFiles: number;
  sentBytes: number;
  outputs?: "remote";
  note?: string;
  unconfirmed?: true;
  disk?: DiskReport;
}

export type SyncRunFolder = (box: RunBox, botId: string, scope: FolderScope, action: "hydrate" | "checkpoint") => Promise<void>;

type RunInput = {
  managedFolder?: FolderScope;
  botId: string;
  folder: string;
  subdir?: string;
  command: string;
  outputs?: "remote";
  active?: () => boolean;
  left?: () => number;
  started?: (record: RunRecord) => void;
  launching?: () => Promise<void>;
  vault?: { names: string[]; handOver: VaultHandOver };
};

export type MaskRunOutput = (vaultNames: readonly string[], output: string) => string;
export const MASKED_TAIL_SPARE_CHARS = 8 * 1024;

function remoteRunOutcome(record: RunRecord, receipt: RemoteRunReceipt, sent: Pick<RunOutcome, "sentFiles" | "sentBytes">): RunOutcome {
  return {
    id: record.id,
    state: "finished",
    exitCode: receipt.exitCode,
    output: receipt.output,
    broughtBack: [],
    skipped: [],
    ...(record.outputs ? { outputs: record.outputs } : {}),
    ...(record.managedFolder ? { savedWorkFolder: true as const } : {}),
    ...sent,
    ...(record.reusedSetup ? { note: "Reused the packages already installed for another copy of this project on your computer." } : {}),
  };
}

export function completedRemoteRun(record: RunRecord, sent = { sentFiles: 0, sentBytes: 0 }): RunOutcome | null {
  return (record.managedFolder || record.outputs === "remote") && record.receipt ? remoteRunOutcome(record, record.receipt, sent) : null;
}

export const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

export function runKey(folder: string): string {
  return createHash("sha256").update(folder).digest("hex").slice(0, 16);
}

export const LOCKFILES = ["pnpm-lock.yaml", "package-lock.json", "yarn.lock", "bun.lock", "bun.lockb", "npm-shrinkwrap.json"] as const;

export function setupKey(dir: string): string | null {
  const hash = createHash("sha256");
  let found = false;
  for (const name of LOCKFILES) {
    let bytes: Buffer;
    try {
      const entry = lstatSync(join(dir, name));
      if (!entry.isFile()) continue;
      bytes = readFileSync(join(dir, name));
    } catch { continue; }
    hash.update(`${name}\0${bytes.length}\0`).update(bytes);
    found = true;
  }
  return found ? hash.digest("hex").slice(0, 24) : null;
}

function safeTransferPath(path: string): boolean {
  return Boolean(path) && !path.startsWith("/") && !path.includes("\\") && !Array.from(path).some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127) && !path.split("/").some(part => part === ".." || part === "." || !part);
}

function sendablePath(path: string): boolean {
  return safeTransferPath(path) && !isGeneratedPath(path) && !path.split("/").some(part => NEVER_SENT.has(part));
}

export function stampFolder(folder: string): FolderStamps {
  const stamps: FolderStamps = {};
  const walk = (at: string) => {
    let names: string[] = [];
    try { names = readdirSync(at); } catch { return; }
    for (const name of names) {
      const path = join(at, name);
      if (!sendablePath(relative(folder, path))) continue;
      let entry;
      try { entry = lstatSync(path); } catch { continue; }
      if (entry.isDirectory()) {
        walk(path);
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        stamps[relative(folder, path)] = { size: entry.size, mtimeMs: Math.floor(entry.mtimeMs) };
      }
    }
  };
  walk(folder);
  return stamps;
}

export function changesSince(before: FolderStamps, now: FolderStamps): { changed: string[]; removed: string[] } {
  const changed = Object.keys(now).filter(sendablePath).filter((path) => before[path]?.size !== now[path].size || before[path]?.mtimeMs !== now[path].mtimeMs).sort();
  const removed = Object.keys(before).filter(sendablePath).filter((path) => !(path in now)).sort();
  return { changed, removed };
}

export function bringBackList(listing: string, maxBytes = MAX_BRING_BACK_BYTES, present: (path: string) => number = () => 0): { take: string[]; skipped: string[] } {
  const take: string[] = [];
  const skipped: string[] = [];
  let total = 0;
  for (const line of listing.split("\n")) {
    const tab = line.indexOf("\t");
    if (tab < 1) continue;
    const size = Number(line.slice(0, tab));
    const path = line.slice(tab + 1).replace(/^\.\//, "");
    if (!safeTransferPath(path) || !Number.isSafeInteger(size) || size < 0 || isGeneratedPath(path) || path.split("/").some(part => SKIPPED_NAMES.has(part))) continue;
    const growth = Math.max(0, size - present(path));
    if (total + growth > maxBytes) { skipped.push(path); continue; }
    total += growth;
    take.push(path);
  }
  return { take, skipped };
}

export interface BringBackRoom {
  bytes: number;
  why: string | null;
}

export const ROOM_FOR_EVERYTHING: BringBackRoom = { bytes: MAX_BRING_BACK_BYTES, why: null };

export function bringBackRoom(space: HomeSpace | null): BringBackRoom {
  if (!space) return ROOM_FOR_EVERYTHING;
  const bytes = roomToAdd(space);
  if (bytes >= MAX_BRING_BACK_BYTES) return ROOM_FOR_EVERYTHING;
  if (bytes <= 0) return { bytes: 0, why: "the home's disk is full" };
  return { bytes, why: `the home's work space has ${workSpaceLeft(space)} left` };
}

export function presentFileBytes(folder: string): (path: string) => number {
  return (path) => {
    try {
      const entry = lstatSync(join(folder, path));
      return entry.isFile() ? entry.size : 0;
    } catch {
      return 0;
    }
  };
}

export function homeChangedSince(folder: string, paths: readonly string[], sent: FolderStamps): string[] {
  return paths.filter((path) => {
    let entry;
    try { entry = lstatSync(join(folder, path)); } catch { return false; }
    const before = sent[path];
    return !before || before.size !== entry.size || before.mtimeMs !== Math.floor(entry.mtimeMs);
  });
}

function tar(args: string[], input?: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn("tar", args, { stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [];
    let err = "";
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => { err += chunk.toString(); });
    child.on("error", reject);
    child.on("close", (code) => code === 0 ? resolve(Buffer.concat(out)) : reject(new Error(`tar failed: ${err.trim() || `exit ${code}`}`)));
    child.stdin.end(input ?? Buffer.alloc(0));
  });
}

export function packFiles(folder: string, paths: readonly string[]): Promise<Buffer> {
  return tar(["-czf", "-", "-C", folder, "--null", "-T", "-"], Buffer.from(paths.map((path) => `${path}\0`).join("")));
}

export function unpackFiles(folder: string, archive: Buffer): Promise<Buffer> {
  return tar(["-xzf", "-", "-C", folder], archive);
}

export function parts(bytes: Buffer, size = PART_BYTES): Buffer[] {
  const out: Buffer[] = [];
  for (let at = 0; at < bytes.length; at += size) out.push(bytes.subarray(at, at + size));
  return out.length ? out : [Buffer.alloc(0)];
}

const saidBy = (result: BoxExec): string => (result.stderr || result.stdout).trim().slice(-600) || `exit ${result.exitCode}`;

function must(result: BoxExec, what: string): BoxExec {
  if (result.exitCode !== 0) throw new Error(`${what} on the cloud computer failed: ${saidBy(result)}`);
  return result;
}

export class ComputerRuns {
  readonly #stateDir: string;
  readonly #now: () => number;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #pollMs: number;
  readonly #windowLookMs: number;

  readonly #syncFolder?: SyncRunFolder;
  readonly #checkpoints = new Map<string, Promise<RemoteRunReceipt>>();

  readonly #bringBackRoom: (record: RunRecord) => BringBackRoom;
  readonly #mask?: MaskRunOutput;
  readonly #diskLimits?: DiskLimits;

  constructor(stateDir: string, options: { now?: () => number; sleep?: (ms: number) => Promise<void>; pollMs?: number; windowLookMs?: number; syncFolder?: SyncRunFolder; bringBackRoom?: (record: RunRecord) => BringBackRoom; mask?: MaskRunOutput; diskLimits?: DiskLimits } = {}) {
    this.#diskLimits = options.diskLimits;
    this.#syncFolder = options.syncFolder;
    this.#mask = options.mask;
    this.#bringBackRoom = options.bringBackRoom ?? (() => ROOM_FOR_EVERYTHING);
    this.#stateDir = stateDir;
    this.#now = options.now ?? Date.now;
    this.#sleep = options.sleep ?? ((ms) => new Promise((done) => setTimeout(done, ms)));
    this.#pollMs = options.pollMs ?? computerRunPollMs();
    this.#windowLookMs = options.windowLookMs ?? WINDOW_LOOK_MS;
  }

  #sentPath(botId: string, key: string) { return join(this.#stateDir, botId, `${key}.sent.json`); }
  #runPath(botId: string, id: string) { return join(this.#stateDir, botId, `run-${id}.json`); }

  #readJson<T>(path: string): T | null {
    try { return JSON.parse(readFileSync(path, "utf8")) as T; } catch { return null; }
  }

  #writeJson(path: string, value: unknown, flush = false) {
    mkdirSync(dirname(path), { recursive: true });
    const temporary = `${path}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify(value), { flush });
      renameSync(temporary, path);
    } finally {
      rmSync(temporary, { force: true });
    }
  }

  #recordRemoteReceipt(record: RunRecord, exitCode: number, output: string, at = this.#now()): RemoteRunReceipt {
    const current = this.record(record.botId, record.id) ?? record;
    if (current.receipt) return current.receipt;
    const receipt = { exitCode, output: output.slice(-OUTPUT_TAIL_CHARS), at };
    try {
      this.#writeJson(this.#runPath(record.botId, record.id), { ...current, receipt }, true);
    } catch (error) {
      throw new Error(`The command finished (run_id ${record.id}). Call run_on_computer with that run_id to retry recording its result.`, { cause: error });
    }
    return receipt;
  }

  async #makeRoom(box: RunBox, keep: string): Promise<DiskReport | undefined> {
    const limits = this.#diskLimits;
    if (!limits) return undefined;
    const answer = await box.exec(computerDiskScript([keep], limits), DISK_EXEC_MS).catch(() => null);
    const report = answer && readDiskReport(answer.stdout);
    return report && (report.removed.length || report.percent >= limits.warnPercent) ? report : undefined;
  }

  async #prepareRunFolder(box: RunBox, input: RunInput, key: string, id: string, subdir: string) {
    let disk = await this.#makeRoom(box, input.managedFolder ? input.folder : `runs/${key}`);
    if (input.managedFolder) {
      if (!box.computerId || !this.#syncFolder) throw new Error("The assigned work folder computer is unavailable.");
      await this.#syncFolder(box, input.botId, input.managedFolder, "hydrate");
      const workDir = subdir ? join(input.folder, subdir) : input.folder;
      const scope = input.managedFolder.path;
      const rel = relative(scope, workDir);
      if (rel === ".." || rel.startsWith("../") || isAbsolute(rel)) throw new Error("The command folder lies outside its assigned work folder.");
      const inside = `case "$PWD/" in "$scope"/*) true;; *) exit 1;; esac`;
      const components = subdir.split("/").filter(Boolean);
      if (components.some(part => part === "." || part === "..")) throw new Error("Invalid job subdirectory.");
      const descend = components.map(part => {
        const name = quote(part);
        return `{ test -e ${name} || test -L ${name} || mkdir -- ${name}; } && cd -P -- ${name} && ${inside}`;
      });
      const prepare = [`mkdir -p runs/.logs`, `scope=$(cd -P -- ${quote(scope)} && pwd -P)`, `cd -P -- ${quote(input.folder)}`, inside, ...descend];
      must(await box.exec(prepare.join(" && "), 30_000), "opening the command's assigned work folder");
      return { workDir, remember: "", now: {} as FolderStamps, reusedSetup: false, sentFiles: 0, sentBytes: 0, disk };
    }
    const remote = `runs/${key}`;
    const now = stampFolder(input.folder);
    const before = this.#readJson<FolderStamps>(this.#sentPath(input.botId, key));
    const present = before ? (await box.exec(`test -d ${quote(remote)} && echo yes || echo no`, 30_000)).stdout.trim() === "yes" : false;
    const { changed, removed } = changesSince(present && before ? before : {}, now);
    const sentBytes = changed.reduce((sum, path) => sum + now[path].size, 0);
    if (sentBytes > MAX_SEND_BYTES) throw new Error(`that folder has ${Math.round(sentBytes / 1024 / 1024)} MB to send; the most is ${MAX_SEND_BYTES / 1024 / 1024} MB. Pick a smaller folder.`);
    const workDir = subdir ? `${remote}/${subdir}` : remote;
    must(await box.exec(`mkdir -p ${quote(remote)} ${quote(workDir)} runs/.in runs/.logs && touch ${quote(remote)} ${quote(workDir)} && rm -f runs/.in/${id}.*`, 30_000), "preparing the folder");
    if (changed.length) {
      const archive = await packFiles(input.folder, changed);
      const pieces = parts(archive);
      for (const [index, piece] of pieces.entries()) await box.write(`runs/.in/${id}.${String(index).padStart(4, "0")}`, piece);
      must(await box.exec(`cat runs/.in/${id}.* | tar -xzf - -C ${quote(remote)} && rm -f runs/.in/${id}.*`, EXEC_MS), "unpacking the files");
    }
    if (removed.length) {
      await box.write(`runs/.in/${id}.removed`, Buffer.from(removed.map((path) => `${path}\0`).join("")));
      must(await box.exec(`cd ${quote(remote)} && xargs -0 rm -f -- < ../.in/${id}.removed; rm -f ../.in/${id}.removed`, EXEC_MS), "removing deleted files");
    }
    this.#writeJson(this.#sentPath(input.botId, key), now);
    const setup = setupKey(subdir ? join(input.folder, subdir) : input.folder);
    let reusedSetup = false;
    if (setup) {
      const inner = quote(`${subdir ? `${subdir}/` : ""}node_modules`);
      const full = this.#diskLimits?.tidyPercent ?? 101;
      const seed = `src=$(cat runs/.setup/${setup} 2>/dev/null); if printf %s "$src" | grep -Eqx '[0-9a-f]{16}' && [ "$src" != ${key} ] && [ -d "runs/$src"/${inner} ] && [ ! -e ${quote(`${workDir}/node_modules`)} ]; then used=$(df -P runs | awk 'NR==2 { sub("%", "", $5); print $5 }'); if [ "\${used:-0}" -ge ${full} ]; then echo "full $used"; else touch -c "runs/$src"/${inner}; cp -a "runs/$src"/${inner} runs/.in/${id}.seed && mv runs/.in/${id}.seed ${quote(`${workDir}/node_modules`)} && echo reused || rm -rf runs/.in/${id}.seed; fi; fi; true`;
      const said = (await box.exec(seed, EXEC_MS)).stdout.trim();
      reusedSetup = said === "reused";
      if (said.startsWith("full ")) disk = { removed: [], ...disk, percent: Number(said.slice(5)) || 0, unseeded: true };
    }
    const remember = setup
      ? `if [ $rc = 0 ] && [ -d "$HOME"/${quote(`${workDir}/node_modules`)} ]; then mkdir -p "$HOME/runs/.setup" && echo ${key} > "$HOME/runs/.setup/${setup}.${id}" && mv -f "$HOME/runs/.setup/${setup}.${id}" "$HOME/runs/.setup/${setup}"; fi; `
      : "";
    return { workDir, remember, now, reusedSetup, sentFiles: changed.length, sentBytes, disk };
  }

  async start(box: RunBox, input: RunInput): Promise<RunRecord & { sentFiles: number; sentBytes: number; unsent?: true; disk?: DiskReport }> {
    const key = runKey(input.folder);
    const id = randomUUID().slice(0, 8);
    const subdir = (input.subdir ?? "").replace(/^\/+|\/+$/g, "");
    const { workDir, remember, now, reusedSetup, sentFiles, sentBytes, disk } = await withinRunWindow(this.#prepareRunFolder(box, input, key, id, subdir), input, this.#windowLookMs);
    const enter = input.managedFolder
      ? `scope=$(cd -P -- ${quote(input.managedFolder.path)} && pwd -P) && cd -P -- ${quote(workDir)} && case "$PWD/" in "$scope"/*) true;; *) false;; esac`
      : `cd ${quote(workDir)}`;
    const script = `export ${RUN_MARKER}=${id}; ps -o pgid= -p $$ | tr -cd 0-9 > "$HOME/runs/.logs/${id}.pgid"; export PATH="$HOME/.local/bin:$PATH"; command -v pnpm > /dev/null || npm install -g --prefix "$HOME/.local" pnpm > /dev/null 2>&1; ${enter} && touch "$HOME/runs/.logs/${id}.start" && ( . "$HOME/runs/.logs/${id}.command" ) > "$HOME/runs/.logs/${id}.log" 2>&1; rc=$?; ${remember}echo $rc > "$HOME/runs/.logs/${id}.exit"`;
    await input.launching?.();
    leaveWhenWindowEnds(input);
    const hand = input.vault?.handOver;
    const handed = hand ? [...hand.env.map((line) => `${line}; `), ...(hand.files.length ? [`( ${enter} && ${hand.files.join(" && ")} ) || exit 1; `] : [])].join("") : "";
    const detached = (lead: string) => hand?.stdin
      ? `${hand.stdin} | ${lead}nohup bash -lc ${quote(script)} > /dev/null 2>&1 &`
      : `${lead}nohup bash -lc ${quote(script)} > /dev/null 2>&1 < /dev/null &`;
    if (hand && !this.#mask) throw new Error("vault items need a mask for the command's output");
    const launch = `exec 9> "$HOME/runs/.logs/${id}.lock" || exit 1; printf '%s\\n' ${quote(input.command)} > "$HOME/runs/.logs/${id}.command" || exit 1; ${handed}if command -v setsid > /dev/null; then ${detached("setsid ")} else set -m; ${detached("")} fi; ${UNSENT_NOTICE_SCRIPT}; ${BOOT_ID}; echo started`;
    const record: RunRecord = { ...(input.managedFolder ? { managedFolder: input.managedFolder } : {}), id, botId: input.botId, key, folder: input.folder, subdir, command: input.command, startedAt: this.#now(), sent: now, marked: true, ...(box.computerId ? { computerId: box.computerId } : {}), ...(box.durableJobs ? { durable: true } : {}), ...(reusedSetup ? { reusedSetup: true } : {}), ...(input.outputs ? { outputs: input.outputs } : {}), ...(input.vault?.names.length ? { vault: input.vault.names } : {}) };
    this.#writeJson(this.#runPath(input.botId, id), { ...record, unconfirmed: true });
    const { unconfirmed, unsent } = await this.#launch(box, record, launch);
    input.started?.(record);
    if (unconfirmed) throw Object.assign(new Error(`${unconfirmed}, so it may or may not be running (run_id ${id}). Call run_on_computer with that run_id to see before running it again.`), { code: START_UNCONFIRMED });
    return { ...record, sentFiles, sentBytes, ...(unsent ? { unsent } : {}), ...(disk ? { disk } : {}) };
  }

  async #launch(box: RunBox, record: RunRecord, launch: string): Promise<{ unconfirmed?: string; unsent?: true }> {
    const path = this.#runPath(record.botId, record.id);
    const answer = await box.exec(launch, 30_000).catch((error: unknown) => neverConnected(error) ? { exitCode: null, stdout: "", stderr: "the computer could not be reached", refused: true } : null);
    if (answer?.exitCode === 0) {
      const boot = stripVTControlCharacters(answer.stdout).split("\n").map((line) => line.trim()).findLast((line) => BOOT_LINE.test(line));
      try { this.#writeJson(path, boot ? { ...record, boot } : record, true); } catch {}
      return answer.stderr.includes(UNSENT_NOTICE) ? { unsent: true } : {};
    }
    if (answer && (neverRan(answer) || (answer.exitCode !== null && answer.exitCode > 0 && answer.exitCode < 124))) {
      rmSync(path, { force: true });
      must(answer, "starting the command");
    }
    const seen = await this.liveness(box, record).catch((): RunLiveness => "unsure");
    if (seen === "alive" || seen === "exited") return {};
    return { unconfirmed: answer ? `Starting the command on the cloud computer failed: ${saidBy(answer)}` : "No answer came back when starting the command" };
  }

  record(botId: string, id: string): RunRecord | null {
    return /^[0-9a-f]{8}$/.test(id) ? this.#readJson<RunRecord>(this.#runPath(botId, id)) : null;
  }

  #bindConfirmedRun(box: RunBox, job: Pick<RunRecord, "id" | "botId">): void {
    if (!box.computerId) return;
    const current = this.record(job.botId, job.id);
    if (!current || current.computerId) return;
    this.#writeJson(this.#runPath(job.botId, job.id), { ...current, computerId: box.computerId, durable: box.durableJobs === true }, true);
  }

  async poll(box: RunBox, record: RunRecord, timeoutMs = POLL_EXEC_MS): Promise<{ done: boolean; exitCode: number | null; output: string }> {
    const names = record.vault ?? [];
    const result = await box.exec(`cat runs/.logs/${record.id}.exit 2>/dev/null; echo '<<<'; cd runs/.logs 2>/dev/null && tail -c ${OUTPUT_TAIL_CHARS + (names.length ? MASKED_TAIL_SPARE_CHARS : 0)} ${record.id}.log 2>/dev/null`, timeoutMs);
    const [head, ...rest] = result.stdout.split("<<<\n");
    const code = head.trim();
    const read = rest.join("<<<\n");
    if (names.length && !this.#mask) throw new Error("this command was handed vault items, and its output cannot be shown without a mask");
    const output = names.length ? this.#mask!(names, read).slice(-OUTPUT_TAIL_CHARS) : read;
    return { done: code !== "", exitCode: code === "" ? null : Number(code), output };
  }

  async gone(box: RunBox, record: RunRecord): Promise<boolean> {
    const seen = await this.liveness(box, record).catch((): RunLiveness => "unsure");
    if (seen !== "dead" && seen !== "cut") return false;
    return !(await this.poll(box, record)).done;
  }

  async #saveOutput(box: RunBox, record: RunRecord, exitCode: number, output: string, at?: number): Promise<RemoteRunReceipt> {
    const existing = this.record(record.botId, record.id)?.receipt;
    if (existing) return existing;
    if (!record.managedFolder) return this.#recordRemoteReceipt(record, exitCode, output, at);
    const key = `${record.botId}/${record.id}`;
    const pending = this.#checkpoints.get(key);
    if (pending) return pending;
    if (!this.#syncFolder || !record.computerId || record.computerId !== box.computerId) throw new Error("Cannot save this job on a different computer.");
    const save = this.#syncFolder(box, record.botId, record.managedFolder, "checkpoint")
      .then(() => this.#recordRemoteReceipt(record, exitCode, output, at), error => {
        throw new Error(`The command finished (run_id ${record.id}). Call run_on_computer with that run_id to retry saving the working folder.`, { cause: error });
      });
    this.#checkpoints.set(key, save);
    try { return await save; } finally { this.#checkpoints.delete(key); }
  }

  async ended(box: RunBox, job: Pick<RunRecord, "botId" | "id" | "computerId">): Promise<{ exitCode: number; at?: number } | null> {
    if (job.computerId && job.computerId !== box.computerId) return null;
    const record = /^[0-9a-f]{8}$/.test(job.id) ? this.record(job.botId, job.id) : null;
    if (!record || (record.computerId && record.computerId !== box.computerId)) return null;
    if ((record.managedFolder || record.outputs === "remote") && record.receipt) return { exitCode: record.receipt.exitCode, at: record.receipt.at };
    const state = await this.poll(box, record);
    if (!state.done || state.exitCode === null || !Number.isInteger(state.exitCode)) return null;
    if (!record.computerId) this.#bindConfirmedRun(box, job);
    const stamp = Number(stripVTControlCharacters((await box.exec(`date -r runs/.logs/${record.id}.exit +%s`, 10_000).catch(() => ({ stdout: "" }))).stdout).trim());
    const at = Number.isFinite(stamp) && stamp > 0 ? stamp * 1000 : undefined;
    if (record.managedFolder || record.outputs === "remote") {
      const receipt = await this.#saveOutput(box, record, state.exitCode, state.output, at);
      return { exitCode: receipt.exitCode, at: receipt.at };
    }
    return { exitCode: state.exitCode, ...(at !== undefined ? { at } : {}) };
  }

  async stop(box: RunBox, record: Pick<RunRecord, "id" | "botId" | "computerId">): Promise<RunStop> {
    if (record.computerId && record.computerId !== box.computerId) return "gone";
    if (!/^[0-9a-f]{8}$/.test(record.id)) return "alive";
    const script = `${onAnotherBoot(this.record(record.botId, record.id)?.boot, "gone")}${groupOf(record.id)} S() { ${survivorsOf(record.id)}; }; `
      + `if [ -n "$pg" ]; then kill -TERM -- -$pg 2>/dev/null; for i in 1 2 3 4 5; do kill -0 -- -$pg 2>/dev/null || break; sleep 1; done; kill -KILL -- -$pg 2>/dev/null; sleep 0.5; fi; `
      + `left=$(S); if [ "$left" = "unsure" ]; then if [ -n "$pg" ] && ! kill -0 -- -$pg 2>/dev/null; then echo partial; else echo alive; fi; exit 0; fi; `
      + `for round in 1 2 3; do [ -z "$left" ] && break; kill -TERM $left 2>/dev/null; sleep 1; left=$(S); [ -n "$left" ] && kill -KILL $left 2>/dev/null; sleep 0.5; left=$(S); done; `
      + `if [ -n "$pg" ] && kill -0 -- -$pg 2>/dev/null; then echo alive; elif [ -n "$left" ]; then echo alive; else echo gone; fi`;
    const said = stripVTControlCharacters((await box.exec(script, 30_000)).stdout).trim();
    return said === "gone" || said === "partial" ? said : "alive";
  }

  async liveness(box: RunBox, record: Pick<RunRecord, "id" | "botId" | "marked" | "computerId">): Promise<RunLiveness> {
    if (record.computerId && record.computerId !== box.computerId) return "dead";
    if (!/^[0-9a-f]{8}$/.test(record.id)) return "unsure";
    if (!(record.marked ?? this.record(record.botId, record.id)?.marked)) return "unsure";
    const logs = `runs/.logs/${record.id}`;
    const boot = this.record(record.botId, record.id)?.boot;
    const script = `if [ -f ${logs}.exit ]; then echo exited; exit 0; fi; ${onAnotherBoot(boot, "cut")}${groupOf(record.id)} `
      + `if [ -n "$pg" ] && kill -0 -- -$pg 2>/dev/null; then echo alive; exit 0; fi; left=$(${survivorsOf(record.id)}); `
      + `if [ "$left" = "unsure" ]; then [ -n "$pg" ] && echo dead || echo unsure; elif [ -n "$left" ]; then echo alive; else echo dead; fi`;
    const said = stripVTControlCharacters((await box.exec(script, 30_000)).stdout).trim();
    const stored = this.record(record.botId, record.id);
    if (said === "exited" || said === "alive") {
      if (stored?.unconfirmed) this.#writeJson(this.#runPath(record.botId, record.id), { ...stored, unconfirmed: false }, true);
      if (!record.computerId) this.#bindConfirmedRun(box, record);
      return said;
    }
    if (said !== "dead") return said === "cut" ? "cut" : "unsure";
    return stored?.unconfirmed && this.#now() - stored.startedAt < UNCONFIRMED_START_MS ? "unsure" : "dead";
  }

  async leftBehind(box: RunBox, record: Pick<RunRecord, "id" | "computerId">): Promise<LeftProcess[]> {
    if (!/^[0-9a-f]{8}$/.test(record.id) || (record.computerId && record.computerId !== box.computerId)) return [];
    const result = await box.exec(leftRunningProbe(RUN_MARKER, record.id), 30_000).catch(() => null);
    return result ? takeLeftRunning(stripVTControlCharacters(result.stderr), record.id).processes : [];
  }

  window(budgetMs = WAIT_IN_ONE_CALL_MS): () => number {
    const until = this.#now() + budgetMs;
    return () => until - this.#now();
  }

  async wait(box: RunBox, record: RunRecord, left: () => number = this.window()) {
    for (;;) {
      const state = await this.poll(box, record, Math.min(POLL_EXEC_MS, Math.max(LEAST_POLL_EXEC_MS, left())));
      if (state.done) return { ...state, lost: false };
      if (await this.gone(box, record)) return { ...state, lost: true };
      if (left() <= 0 || (!box.durableJobs && this.#now() - record.startedAt >= MAX_RUN_MS)) return { ...state, lost: false };
      await this.#sleep(Math.min(this.#pollMs, left()));
    }
  }

  async bringBack(box: RunBox, record: RunRecord): Promise<{ broughtBack: string[]; skipped: string[]; conflicts: string[]; room: BringBackRoom }> {
    const remote = `runs/${record.key}`;
    const given = this.#bringBackRoom(record);
    const room = { bytes: Math.max(0, Math.min(MAX_BRING_BACK_BYTES, given.bytes)), why: given.why };
    const lister = `import os,sys\nskip=set(sys.argv[2].split(","))\nsince=os.stat(sys.argv[1]).st_mtime\nfor root,dirs,files in os.walk("."):\n  dirs[:]=[d for d in dirs if d not in skip]\n  for f in files:\n    p=os.path.join(root,f)\n    try: st=os.lstat(p)\n    except OSError: continue\n    if st.st_mtime>=since: print(f"{st.st_size}\\t{p}")\n`;
    const listing = must(await box.exec(`cd ${quote(remote)} && python3 -c ${quote(lister)} ../.logs/${record.id}.start ${quote([...SKIPPED_NAMES].join(","))}`, EXEC_MS), "listing changed files");
    const { take, skipped } = bringBackList(listing.stdout, room.bytes, presentFileBytes(record.folder));
    const conflicts = homeChangedSince(record.folder, take, record.sent);
    const fetch = take.filter((path) => !conflicts.includes(path));
    if (!fetch.length) return { broughtBack: [], skipped, conflicts, room };
    await box.write(`runs/.in/${record.id}.back`, Buffer.from(fetch.map((path) => `${path}\0`).join("")));
    const packed = must(await box.exec(`cd ${quote(remote)} && tar -czf - --null -T ../.in/${record.id}.back | split -b ${PART_BYTES} -a 4 - ../.in/${record.id}.out. && ls ../.in/ | grep '^${record.id}\\.out\\.' | sort`, EXEC_MS), "packing the results");
    const pieces: Buffer[] = [];
    for (const name of packed.stdout.split("\n").map((line) => line.trim()).filter(Boolean)) pieces.push(await box.read(`runs/.in/${name}`));
    await box.exec(`rm -f runs/.in/${record.id}.*`, 30_000).catch(() => null);
    await unpackFiles(record.folder, Buffer.concat(pieces));
    const sent = { ...Object.fromEntries(Object.entries(record.sent).filter(([path]) => sendablePath(path))), ...stampFolder(record.folder) };
    this.#writeJson(this.#sentPath(record.botId, record.key), sent);
    return { broughtBack: fetch, skipped, conflicts, room };
  }

  async run(box: RunBox, input: RunInput): Promise<RunOutcome> {
    const left = input.left ?? this.window();
    const started = await this.start(box, { ...input, left });
    const finished = await this.finish(box, started, { sentFiles: started.sentFiles, sentBytes: started.sentBytes }, left);
    const disk = bothDiskReports(started.disk, finished.disk);
    const outcome = disk ? { ...finished, disk } : finished;
    return started.unsent ? { ...outcome, note: [UNSENT_NOTICE, outcome.note].filter(Boolean).join(" ") } : outcome;
  }

  async finish(box: RunBox, record: RunRecord, sent = { sentFiles: 0, sentBytes: 0 }, left: () => number = this.window()): Promise<RunOutcome> {
    if (record.managedFolder || record.outputs === "remote") {
      const completed = completedRemoteRun(this.record(record.botId, record.id) ?? record, sent);
      if (completed) return completed;
    }
    if (record.computerId && record.computerId !== box.computerId) return { id: record.id, state: "failed", exitCode: null, output: "", broughtBack: [], skipped: [], ...sent,
      note: "The computer that started this command is no longer assigned to this dog." };
    const state = await this.wait(box, record, left);
    if (state.lost) {
      const cut = await this.liveness(box, record).catch((): RunLiveness => "unsure") === "cut";
      return { id: record.id, state: "failed", exitCode: null, output: state.output, broughtBack: [], skipped: [], ...sent,
        note: cut
          ? "Your cloud computer restarted while this was running, so it may not have finished. Check what it left, and what it may already have sent or changed, before running it again."
          : "It stopped before finishing and left no exit code. Run it again if you still need its result." };
    }
    if (!state.done) {
      const overdue = !box.durableJobs && this.#now() - record.startedAt >= MAX_RUN_MS;
      if (overdue) await this.stop(box, record).catch(() => "alive");
      const unconfirmed = !overdue && this.record(record.botId, record.id)?.unconfirmed === true;
      return { id: record.id, state: overdue ? "failed" : "running", exitCode: null, output: state.output, broughtBack: [], skipped: [], ...sent, ...(unconfirmed ? { unconfirmed } : {}),
        note: overdue ? "Stopped after 2 hours." : unconfirmed
          ? `Nothing shows yet that it started. Call run_on_computer again with run_id "${record.id}" in a few minutes before running it again.`
          : `Still running. Call run_on_computer again with run_id "${record.id}" to keep waiting. That call waits up to its wait_minutes (default 4).` };
    }
    if (record.managedFolder || record.outputs === "remote") {
      if (state.exitCode === null || !Number.isInteger(state.exitCode)) throw new Error("The cloud computer returned an invalid exit code.");
      const receipt = await this.#saveOutput(box, record, state.exitCode, state.output);
      const disk = left() > DISK_EXEC_MS ? await this.#makeRoom(box, record.managedFolder ? record.folder : `runs/${record.key}`) : undefined;
      return { ...remoteRunOutcome(record, receipt, sent), ...(disk ? { disk } : {}) };
    }
    if (left() <= 0) return { id: record.id, state: "running", exitCode: state.exitCode, output: state.output, broughtBack: [], skipped: [], ...sent,
      note: `It finished, but this call ran out of time before bringing its files back. Call run_on_computer again with run_id "${record.id}" to bring them back.` };
    const back = await this.bringBack(box, record);
    const disk = left() > DISK_EXEC_MS ? await this.#makeRoom(box, record.managedFolder ? record.folder : `runs/${record.key}`) : undefined;
    const conflictNote = back.conflicts.length ? ` Kept your copy of ${back.conflicts.length} file(s) changed here while it ran: ${back.conflicts.slice(0, 10).join(", ")}.` : "";
    const reusedNote = record.reusedSetup ? " Reused the packages already installed for another copy of this project on your computer." : "";
    const skippedNote = !back.skipped.length ? ""
      : back.room.why
        ? ` Left ${back.skipped.length} file(s) on the computer because ${back.room.why}: ${back.skipped.slice(0, 10).join(", ")}.`
        : ` Left ${back.skipped.length} large file(s) on the computer: ${back.skipped.slice(0, 10).join(", ")}.`;
    return { id: record.id, state: "finished", exitCode: state.exitCode, output: state.output, broughtBack: back.broughtBack, skipped: back.skipped, ...sent,
      ...(reusedNote || conflictNote || skippedNote ? { note: (reusedNote + conflictNote + skippedNote).trim() } : {}), ...(disk ? { disk } : {}) };
  }
}
