import { lstat, mkdir, readdir, readFile, realpath, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import type { Stats } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

export type FolderTrouble = "down" | "busy" | "waking";

const TROUBLE_TEXT: Record<FolderTrouble, string> = {
  down: "This dog's folder is not answering right now; it was left unchanged and will be tried again shortly.",
  busy: "This dog's folder is busy with other work right now; it was left unchanged and will be tried again shortly.",
  waking: "This dog's computer is waking up, so its folder is not ready yet; it was left unchanged and will be tried again shortly.",
};

const TROUBLE_CODE: Record<FolderTrouble, string> = { down: "EMOUNTDOWN", busy: "EMOUNTBUSY", waking: "EMOUNTWAKING" };

export class MountDown extends Error {
  readonly code: string;
  readonly folder: string;
  readonly reason: FolderTrouble;
  constructor(folder: string, reason: FolderTrouble = "down") {
    super(TROUBLE_TEXT[reason]);
    this.code = TROUBLE_CODE[reason];
    this.folder = folder;
    this.reason = reason;
  }
}

export class MountBusy extends MountDown {
  constructor(folder: string) { super(folder, "busy"); }
}

export class MountWaking extends MountDown {
  constructor(folder: string) { super(folder, "waking"); }
}

export function unavailable(folder: string, reason: FolderTrouble): MountDown {
  return reason === "busy" ? new MountBusy(folder) : reason === "waking" ? new MountWaking(folder) : new MountDown(folder);
}

const TRIPPING = new Set(["EIO", "ETIMEDOUT", "ENOTCONN", "EHOSTDOWN", "ECONNABORTED", "ESTALE", ...Object.values(TROUBLE_CODE)]);

export type ComputerState = "asleep" | "starting" | "running" | "gone" | "unknown";

export type FolderTroubleChange =
  | { change: "trouble"; folder: string; trouble: FolderTrouble; detail: string }
  | { change: "answers"; folder: string; trouble: FolderTrouble; downMs: number; tries: number }
  | { change: "unwatched"; folder: string; trouble: FolderTrouble; downMs: number; computer: ComputerState };

export interface MountGuardOptions {
  roots: () => readonly string[];
  timeoutMs?: number;
  writeTimeoutMs?: number;
  writeSlowMs?: number;
  coolMs?: number;
  coolMaxMs?: number;
  queueMs?: number;
  perFolder?: number;
  inAll?: number;
  threadsInAll?: number;
  wakesInAll?: number;
  slowMs?: number;
  folders?: () => readonly string[];
  chatRoots?: () => readonly string[];
  now?: () => number;
  probe?: (folder: string) => Promise<unknown>;
  computerState?: (folder: string) => Promise<ComputerState>;
  wakeComputer?: (folder: string, budgetMs: number) => Promise<unknown>;
  firstOpenMs?: number;
  refusedSayMs?: number;
  log?: (line: string) => void;
  onChange?: (change: FolderTroubleChange) => void;
}

interface FolderState {
  running: number;
  slow: number;
  waiting: number;
  ops: Set<Slot>;
  downUntil: number;
  trouble: FolderTrouble | null;
  streak: number;
  downSince: number;
  probing: Promise<boolean> | null;
  waking: Promise<boolean> | null;
  computer: Promise<void> | null;
  openedFirst: boolean;
  recheck: ReturnType<typeof setTimeout> | null;
  recheckedAt: number;
}

export interface RunOptions {
  patienceMs?: number;
  op?: string;
  needsComputer?: boolean;
}

export interface MountGuard {
  folderOf(path: string): string | null;
  isDown(path: string): boolean;
  trouble(path: string): FolderTrouble | null;
  checkBack(path: string): Promise<boolean> | null;
  run<T>(path: string, op: () => Promise<T>, options?: RunOptions): Promise<T>;
  wake(path: string, warm?: () => Promise<unknown>): Promise<boolean>;
  onAnswer(path: string, listener: () => void): () => void;
  close(): void;
  state(): Array<{ folder: string; running: number; counted: number; waiting: number; downForMs: number; trouble: FolderTrouble | null; streak: number; waking: boolean }>;
}

export const MOUNT_OP_TIMEOUT_MS = 10_000;
export const MOUNT_WRITE_OP_TIMEOUT_MS = 45_000;
export const MOUNT_WRITE_SLOW_MS = 15_000;
export const MOUNT_LATE_FINISH_LOG_MS = 10_000;
export const MOUNT_COOL_MS = 5_000;
export const MOUNT_COOL_MAX_MS = 120_000;
export const MOUNT_QUEUE_MS = 60_000;
export const MOUNT_REFUSED_SAY_MS = 60_000;
export const MOUNT_OPS_PER_FOLDER = 4;
export const MOUNT_OPS_IN_ALL = 8;
export const MOUNT_THREADS_IN_ALL = 12;
export const MOUNT_WAKES_IN_ALL = 4;
export const MOUNT_OP_SLOW_MS = 1_000;
export const MOUNT_WAKE_PATIENCE_MS = 90_000;
export const MOUNT_STATE_ASK_MS = 3_000;
export const MOUNT_WRITE_PATIENCE_MS = 60_000;
export const MOUNT_FIRST_OPEN_MS = 45_000;
export const MOUNT_COMPUTER_WAKE_MS = 240_000;
export const BACKOFF_FIRST_MS = 250;
export const BACKOFF_MAX_MS = 8_000;
const TROUBLE_COOL_SHARE: Record<FolderTrouble, number> = { busy: 0.4, waking: 1, down: 1 };

interface Slot {
  counted: boolean;
  slowed: boolean;
  slow?: ReturnType<typeof setTimeout>;
  folder: string;
  began: number;
}

const pause = (ms: number) => new Promise<void>((resolve) => { const timer = setTimeout(resolve, ms); timer.unref?.(); });

export function backoffMs(attempt: number, random: () => number = Math.random): number {
  const base = Math.min(BACKOFF_MAX_MS, BACKOFF_FIRST_MS * 2 ** Math.max(0, attempt));
  return Math.round(base * (0.75 + random() * 0.5));
}

export function coolFor(trouble: FolderTrouble, streak: number, coolMs = MOUNT_COOL_MS, coolMaxMs = MOUNT_COOL_MAX_MS): number {
  return Math.min(coolMaxMs, Math.round(coolMs * TROUBLE_COOL_SHARE[trouble] * 2 ** Math.max(0, streak - 1)));
}

export function troubleOf(state: ComputerState): FolderTrouble {
  if (state === "starting") return "waking";
  if (state === "asleep" || state === "gone") return "busy";
  return "down";
}

export async function untilFolderAnswers<T>(work: () => Promise<T>, patienceMs: number, clock: () => number = Date.now): Promise<T> {
  const deadline = clock() + patienceMs;
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await work();
    } catch (error) {
      if (!(error instanceof MountDown)) throw error;
      const left = deadline - clock();
      if (left <= 0) throw error;
      await pause(Math.min(left, backoffMs(attempt)));
    }
  }
}

export function createMountGuard(options: MountGuardOptions): MountGuard {
  const timeoutMs = options.timeoutMs ?? MOUNT_OP_TIMEOUT_MS;
  const writeTimeoutMs = options.writeTimeoutMs ?? MOUNT_WRITE_OP_TIMEOUT_MS;
  const writeSlowMs = options.writeSlowMs ?? MOUNT_WRITE_SLOW_MS;
  const coolMs = options.coolMs ?? MOUNT_COOL_MS;
  const coolMaxMs = options.coolMaxMs ?? MOUNT_COOL_MAX_MS;
  const queueMs = options.queueMs ?? MOUNT_QUEUE_MS;
  const perFolder = options.perFolder ?? MOUNT_OPS_PER_FOLDER;
  const inAll = options.inAll ?? MOUNT_OPS_IN_ALL;
  const threadsInAll = options.threadsInAll ?? MOUNT_THREADS_IN_ALL;
  let threadsRunning = 0;
  const wakesInAll = options.wakesInAll ?? MOUNT_WAKES_IN_ALL;
  const slowMs = options.slowMs ?? MOUNT_OP_SLOW_MS;
  const log = options.log ?? ((line: string) => console.error(line));
  const changed = (change: FolderTroubleChange) => {
    try { options.onChange?.(change); } catch (error) { log(`mount guard: noting ${change.folder} failed (${error instanceof Error ? error.message : String(error)})`); }
  };
  let runningInAll = 0;
  let wakesRunning = 0;
  const wakeQueue: Array<() => void> = [];
  const now = options.now ?? (() => Date.now());
  const probe = options.probe ?? ((folder: string) => stat(folder));
  const folders = new Map<string, FolderState>();

  const folderOf = (path: string): string | null => {
    for (const folder of options.folders?.() ?? []) {
      if (path === folder || path.startsWith(folder.endsWith(sep) ? folder : `${folder}${sep}`)) return folder;
    }
    for (const root of options.chatRoots?.() ?? []) {
      const rel = relative(root, path);
      if (rel === "") return root;
      if (rel.startsWith("..") || isAbsolute(rel)) continue;
      return join(root, ...rel.split(sep).slice(0, 2));
    }
    for (const root of options.roots()) {
      const rel = relative(root, path);
      if (rel === "") return root;
      if (rel.startsWith("..") || isAbsolute(rel)) continue;
      return join(root, rel.split(sep)[0]!);
    }
    return null;
  };
  const stateOf = (folder: string): FolderState => {
    let found = folders.get(folder);
    if (!found) {
      found = { running: 0, slow: 0, waiting: 0, ops: new Set(), downUntil: 0, trouble: null, streak: 0, downSince: 0, probing: null, waking: null, computer: null, openedFirst: true, recheck: null, recheckedAt: Number.NEGATIVE_INFINITY };
      folders.set(folder, found);
    }
    return found;
  };
  const forgetIfQuiet = (folder: string, state: FolderState) => {
    if (state.running || state.slow || state.waiting || state.ops.size || state.trouble || state.probing || state.waking || state.computer || !state.openedFirst) return;
    if (folders.get(folder) === state) folders.delete(folder);
  };
  const listeners = new Map<string, Set<() => void>>();
  let closed = false;
  const tell = (folder: string) => {
    const waiting = listeners.get(folder);
    listeners.delete(folder);
    for (const listener of waiting ?? []) {
      try { listener(); } catch (error) { log(`mount guard: a listener for ${folder} failed (${error instanceof Error ? error.message : String(error)})`); }
    }
  };
  const stopRecheck = (state: FolderState) => {
    if (state.recheck) clearTimeout(state.recheck);
    state.recheck = null;
  };
  const askComputer = async (folder: string): Promise<ComputerState> => {
    if (!options.computerState) return "unknown";
    const asked = options.computerState(folder).catch((): ComputerState => "unknown");
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<ComputerState>((resolve) => { timer = setTimeout(() => resolve("unknown"), MOUNT_STATE_ASK_MS); timer.unref?.(); });
    try { return await Promise.race([asked, late]); } finally { clearTimeout(timer); }
  };
  const scheduleRecheck = (folder: string, state: FolderState) => {
    if (closed || state.trouble === null || state.recheck || folders.get(folder) !== state) return;
    const at = Math.max(state.downUntil, state.recheckedAt + coolMaxMs);
    state.recheck = setTimeout(() => {
      state.recheck = null;
      void recheck(folder, state).catch((error: unknown) => log(`mount guard: rechecking ${folder} failed (${error instanceof Error ? error.message : String(error)})`));
    }, Math.max(0, at - now()));
    state.recheck.unref?.();
  };
  const recheck = async (folder: string, state: FolderState) => {
    if (closed || state.trouble === null || folders.get(folder) !== state) return;
    if (state.downUntil > now() || state.recheckedAt + coolMaxMs > now()) { scheduleRecheck(folder, state); return; }
    const computer = await askComputer(folder);
    if (computer === "asleep" || computer === "gone") {
      log(`mount guard: ${folder} stops rechecking on its own; its computer is ${computer}`);
      if (state.trouble !== null) changed({ change: "unwatched", folder, trouble: state.trouble, downMs: now() - state.downSince, computer });
      return;
    }
    state.recheckedAt = now();
    await recovered(folder, state);
    scheduleRecheck(folder, state);
  };
  const waiters = new Set<{ folder: string; take: () => boolean }>();
  const offer = () => { for (const waiter of waiters) waiter.take(); };
  const held = new Set<Slot>();
  const refusedSayMs = options.refusedSayMs ?? MOUNT_REFUSED_SAY_MS;
  let refused = 0;
  let refusedSaidAt = Number.NEGATIVE_INFINITY;
  const sayRefused = (folder: string) => {
    refused += 1;
    if (now() - refusedSaidAt < refusedSayMs) return;
    let longest: Slot | undefined;
    for (const slot of held) if (!longest || slot.began < longest.began) longest = slot;
    const holding = longest ? `, the longest for ${Math.round((now() - longest.began) / 1000)} s on ${longest.folder}` : "";
    log(`mount guard: ${refused} call${refused === 1 ? "" : "s"} waited ${queueMs / 1000} s for a turn and got none, the last on ${folder}; ${threadsRunning} of ${threadsInAll} file threads are held${holding}`);
    refused = 0;
    refusedSaidAt = now();
  };
  const uncount = (slot: Slot) => {
    if (!slot.counted) return;
    slot.counted = false;
    runningInAll -= 1;
    offer();
  };
  const trip = (folder: string, state: FolderState, trouble: FolderTrouble, detail: string) => {
    const first = state.trouble === null;
    if (first) state.downSince = now();
    if (first) changed({ change: "trouble", folder, trouble, detail });
    state.streak = state.trouble === trouble ? state.streak + 1 : 1;
    state.trouble = trouble;
    const cool = coolFor(trouble, state.streak, coolMs, coolMaxMs);
    state.downUntil = now() + cool;
    for (const slot of state.ops) uncount(slot);
    offer();
    const seconds = Math.max(1, Math.round(cool / 1000));
    const said = trouble === "down" ? "is not answering" : trouble === "waking" ? "is waiting for its computer to wake" : "is slow to answer";
    if (state.streak === 1 || (state.streak & (state.streak - 1)) === 0) {
      log(`mount guard: ${folder} ${said} (${detail}); calls fail fast for ${seconds} s, try ${state.streak}`);
    }
    scheduleRecheck(folder, state);
  };
  const answered = (folder: string, state: FolderState) => {
    if (state.trouble === null) {
      forgetIfQuiet(folder, state);
      return;
    }
    log(`mount guard: ${folder} answers again after ${Math.round((now() - state.downSince) / 1000)} s (${state.trouble}, ${state.streak} tr${state.streak === 1 ? "y" : "ies"})`);
    changed({ change: "answers", folder, trouble: state.trouble, downMs: now() - state.downSince, tries: state.streak });
    state.trouble = null;
    state.streak = 0;
    state.downUntil = 0;
    state.recheckedAt = Number.NEGATIVE_INFINITY;
    stopRecheck(state);
    forgetIfQuiet(folder, state);
    tell(folder);
  };
  const timed = <T>(work: Promise<T>, limitMs = timeoutMs): Promise<T> => new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(Object.assign(new Error("The folder did not answer in time."), { code: "ETIMEDOUT" })), limitMs);
    timer.unref?.();
    work.then((value) => { clearTimeout(timer); resolve(value); }, (error: unknown) => { clearTimeout(timer); reject(error); });
  });
  const acquire = (folder: string, state: FolderState, slowAfterMs: number): Promise<Slot> => new Promise<Slot>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let queued = false;
    const waiter = {
      folder,
      take: () => {
        if (state.downUntil > now()) { finish(); reject(unavailable(folder, state.trouble ?? "down")); return true; }
        if (state.running >= (state.slow > 0 ? 1 : perFolder) || runningInAll >= inAll || threadsRunning >= threadsInAll) return false;
        const slot: Slot = { counted: true, slowed: false, folder, began: now() };
        state.running += 1;
        threadsRunning += 1;
        state.ops.add(slot);
        held.add(slot);
        runningInAll += 1;
        finish();
        slot.slow = setTimeout(() => { slot.slowed = true; state.slow += 1; uncount(slot); }, slowAfterMs);
        slot.slow.unref?.();
        resolve(slot);
        return true;
      },
    };
    const finish = () => {
      if (timer) clearTimeout(timer);
      if (waiters.delete(waiter) && queued) state.waiting -= 1;
    };
    if (waiter.take()) return;
    waiters.add(waiter);
    queued = true;
    state.waiting += 1;
    timer = setTimeout(() => { finish(); sayRefused(folder); reject(new MountBusy(folder)); forgetIfQuiet(folder, state); }, queueMs);
    timer.unref?.();
  });
  const release = (_folder: string, state: FolderState, slot: Slot) => {
    clearTimeout(slot.slow);
    if (slot.slowed) state.slow -= 1;
    state.running -= 1;
    threadsRunning -= 1;
    state.ops.delete(slot);
    held.delete(slot);
    if (slot.counted) {
      slot.counted = false;
      runningInAll -= 1;
    }
    offer();
  };
  const tripping = (error: unknown) => TRIPPING.has(String((error as NodeJS.ErrnoException | null)?.code));
  const classify = async (folder: string, state: FolderState): Promise<FolderTrouble> => {
    if (state.waking || state.computer || !state.openedFirst) return "waking";
    if (!options.computerState) return "down";
    return troubleOf(await askComputer(folder));
  };
  const guarded = async <T>(folder: string, state: FolderState, op: () => Promise<T>, label = "call", writes = false): Promise<T> => {
    const slot = await acquire(folder, state, writes ? writeSlowMs : slowMs);
    const began = now();
    const first = !state.openedFirst;
    let tripped = false;
    const work = Promise.resolve().then(op);
    const settle = (outcome: string) => {
      release(folder, state, slot);
      if (tripped && now() - began >= MOUNT_LATE_FINISH_LOG_MS) log(`mount guard: ${folder} ${label} that was called down finished after ${Math.round((now() - began) / 100) / 10} s (${outcome})`);
    };
    work.then(() => settle("ok"), (error: unknown) => settle(String((error as NodeJS.ErrnoException | null)?.code ?? "failed")));
    if (first) void work.then(() => { state.openedFirst = true; }, () => { state.openedFirst = true; });
    try {
      const value = await timed(work, first ? options.firstOpenMs ?? MOUNT_FIRST_OPEN_MS : writes ? writeTimeoutMs : timeoutMs);
      answered(folder, state);
      return value;
    } catch (error) {
      if (error instanceof MountDown) throw error;
      if (!tripping(error)) {
        answered(folder, state);
        throw error;
      }
      const code = String((error as NodeJS.ErrnoException).code);
      tripped = true;
      const trouble = await classify(folder, state);
      trip(folder, state, trouble, `${label} ${code} after ${Math.round((now() - began) / 100) / 10} s`);
      throw unavailable(folder, trouble);
    }
  };
  const recovered = (folder: string, state: FolderState): Promise<boolean> => {
    if (state.trouble === "down" && state.running > 0) return Promise.resolve(false);
    state.probing ??= guarded(folder, state, () => probe(folder), "probe").then(() => true, (error: unknown) => !(error instanceof MountDown)).finally(() => { state.probing = null; });
    return state.probing;
  };
  const computerUp = async (folder: string, state: FolderState, patienceMs: number): Promise<void> => {
    if (!options.wakeComputer || !options.computerState) return;
    if (!state.computer) {
      const began = now();
      state.computer = (async () => {
        const current = await options.computerState!(folder).catch((): ComputerState => "unknown");
        if (current === "running" || current === "unknown") return;
        log(`mount guard: waking ${folder}'s computer (${current}) before writing to it`);
        await wakeTurn();
        try { await options.wakeComputer!(folder, MOUNT_COMPUTER_WAKE_MS); } finally { wakeDone(); }
        state.openedFirst = false;
        log(`mount guard: ${folder}'s computer is up after ${Math.round((now() - began) / 1000)} s`);
      })().finally(() => { state.computer = null; });
      void state.computer.catch(() => undefined);
    }
    const waited = state.computer;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<"late">((resolve) => { timer = setTimeout(() => resolve("late"), Math.max(0, patienceMs)); timer.unref?.(); });
    try {
      const outcome = await Promise.race([waited.then(() => "up" as const, () => "failed" as const), late]);
      if (outcome !== "up") throw new MountWaking(folder);
    } finally {
      clearTimeout(timer);
    }
  };
  const once = async <T>(path: string, op: () => Promise<T>, label?: string, needsComputer = false, patienceMs?: number): Promise<T> => {
    const folder = folderOf(path);
    if (!folder) return op();
    const state = stateOf(folder);
    if (needsComputer) await computerUp(folder, state, patienceMs ?? MOUNT_WRITE_PATIENCE_MS);
    if (state.downUntil > now()) throw unavailable(folder, state.trouble ?? "down");
    if (state.trouble !== null && !(await recovered(folder, state))) throw unavailable(folder, state.trouble ?? "down");
    return guarded(folder, state, op, label, needsComputer);
  };
  const run = async <T>(path: string, op: () => Promise<T>, runOptions: RunOptions = {}): Promise<T> => {
    const patienceMs = runOptions.patienceMs ?? 0;
    const needsComputer = runOptions.needsComputer === true;
    if (patienceMs <= 0) return once(path, op, runOptions.op, needsComputer);
    const deadline = Date.now() + patienceMs;
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await once(path, op, runOptions.op, needsComputer, Math.max(0, deadline - Date.now()));
      } catch (error) {
        if (!(error instanceof MountDown)) throw error;
        const left = deadline - Date.now();
        if (left <= 0) throw error;
        const state = folders.get(error.folder);
        const cooling = state ? Math.max(0, state.downUntil - now()) : 0;
        await pause(Math.min(left, Math.max(cooling, backoffMs(attempt))));
      }
    }
  };
  const wakeTurn = (): Promise<void> => {
    if (wakesRunning < wakesInAll) {
      wakesRunning += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => wakeQueue.push(() => { wakesRunning += 1; resolve(); }));
  };
  const wakeDone = () => {
    wakesRunning -= 1;
    wakeQueue.shift()?.();
  };

  return {
    folderOf,
    isDown(path) {
      const folder = folderOf(path);
      return folder !== null && (folders.get(folder)?.downUntil ?? 0) > now();
    },
    trouble(path) {
      const folder = folderOf(path);
      const state = folder === null ? undefined : folders.get(folder);
      if (!state) return null;
      if (state.waking || state.computer) return "waking";
      return state.downUntil > now() ? state.trouble : null;
    },
    checkBack(path) {
      const folder = folderOf(path);
      const state = folder === null ? undefined : folders.get(folder);
      if (!folder || !state || state.trouble === null || state.waking || state.computer) return null;
      if (state.downUntil > now()) return Promise.resolve(false);
      return recovered(folder, state);
    },
    run,
    wake(path, warm) {
      const folder = folderOf(path);
      if (!folder) return Promise.resolve(true);
      const state = stateOf(folder);
      if (state.waking) return state.waking;
      const waking = (async () => {
        await wakeTurn();
        try {
          if (warm) await untilFolderAnswers(warm, MOUNT_WAKE_PATIENCE_MS);
          else await run(folder, () => probe(folder), { patienceMs: MOUNT_WAKE_PATIENCE_MS, op: "wake" });
          return true;
        } catch {
          return false;
        } finally {
          wakeDone();
        }
      })().finally(() => {
        state.waking = null;
        forgetIfQuiet(folder, state);
      });
      state.waking = waking;
      return waking;
    },
    onAnswer(path, listener) {
      const folder = folderOf(path);
      const state = folder === null ? undefined : folders.get(folder);
      if (closed || !folder || !state || state.trouble === null) {
        queueMicrotask(listener);
        return () => {};
      }
      const waiting = listeners.get(folder) ?? new Set<() => void>();
      waiting.add(listener);
      listeners.set(folder, waiting);
      return () => {
        waiting.delete(listener);
        if (!waiting.size && listeners.get(folder) === waiting) listeners.delete(folder);
      };
    },
    close() {
      closed = true;
      for (const state of folders.values()) stopRecheck(state);
      listeners.clear();
    },
    state() {
      return [...folders].map(([folder, state]) => ({ folder, running: state.running, counted: [...state.ops].filter((slot) => slot.counted).length, waiting: state.waiting, downForMs: Math.max(0, state.downUntil - now()), trouble: state.trouble, streak: state.streak, waking: state.waking !== null }));
    },
  };
}

export interface MountFiles {
  mkdir(path: string): Promise<void>;
  readText(path: string): Promise<string | null>;
  lstat(path: string): Promise<Stats | null>;
  realpath(path: string): Promise<string>;
  writeAtomic(path: string, data: string): Promise<void>;
  unlink(path: string): Promise<void>;
  statOf(path: string): Promise<Stats>;
  list(path: string): Promise<string[]>;
  remove(path: string): Promise<void>;
}

const missing = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code === "ENOENT";

export function mountFiles(guard: MountGuard): MountFiles {
  return {
    async mkdir(path) {
      const found = await guard.run(path, () => lstat(path).catch((error: unknown) => { if (missing(error)) return null; throw error; }), { op: "lstat" });
      if (found?.isDirectory()) return;
      const folder = guard.folderOf(resolve(path));
      await guard.run(path, () => mkdir(path, { recursive: true, mode: 0o700 }), { op: "mkdir", needsComputer: folder !== null && folder !== resolve(path) });
    },
    readText: (path) => guard.run(path, () => readFile(path, "utf8").catch((error: unknown) => { if (missing(error)) return null; throw error; }), { op: "read" }),
    lstat: (path) => guard.run(path, (): Promise<Stats | null> => lstat(path).catch((error: unknown) => { if (missing(error)) return null; throw error; }), { op: "lstat" }),
    realpath: (path) => guard.run(path, () => realpath(path), { op: "realpath" }),
    async writeAtomic(path, data) {
      await guard.run(path, async () => {
        const temporary = `${path}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
        await writeFile(temporary, data, { mode: 0o600 });
        await rename(temporary, path).catch(async (error: unknown) => { await unlink(temporary).catch(() => {}); throw error; });
      }, { op: "write", needsComputer: true });
    },
    async unlink(path) { await guard.run(path, () => unlink(path).catch((error: unknown) => { if (!missing(error)) throw error; }), { op: "unlink", needsComputer: true }); },
    statOf: (path) => guard.run(path, (): Promise<Stats> => stat(path), { op: "stat" }),
    list: (path) => guard.run(path, () => readdir(path).catch((error: unknown) => { if (missing(error)) return [] as string[]; throw error; }), { op: "list" }),
    async remove(path) { await guard.run(path, () => rm(path, { recursive: true, force: true }), { op: "remove" }); },
  };
}
