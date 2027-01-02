import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { ENGINE_FOLDER_STATE, guestFolderDir, type EngineWorkFolder } from "./engine-folder-sync.ts";
import {
  BUSY_PREFIX,
  FOLDER_TIMEOUT_PREFIX,
  pidAlive,
  readHolder,
  reclaimStaleLock,
  removeHolder,
} from "./folder-lock-holder.ts";

export const GUEST_FOLDER_HELPER = "/home/dog/.laterdog-engine/work-folders/helper.mjs";
export const GUEST_FOLDER_TOOL = "/home/dog/.laterdog-engine/work-folders/helper-native";
export const GUEST_FOLDER_TOOL_OFF = "/home/dog/.laterdog-engine/work-folders/helper-native.off";
export const FOLDER_TOOL_DOMAIN_FAILURE = 1;
export const DEFAULT_FOLDER_TIMEOUT_MS = 5 * 60_000;
export const DEFAULT_FOLDER_STALL_MS = 3 * 60_000;

const KILL_GRACE_MS = 3_000;

type FolderReceipt = { revision: string; manifest: string; changed: boolean; phasesMs?: unknown };
type FolderOptions = {
  entry?: string;
  state?: string;
  signal?: AbortSignal;
  onProgress?: () => void;
  native?: string;
  timeoutMs?: number;
  stallMs?: number;
  maxHoldMs?: number;
  reclaim?: typeof reclaimStaleLock;
};
type Attempt = { kind: "done"; receipt: FolderReceipt } | { kind: "failed"; error: Error } | { kind: "unusable"; reason: string };

const shellQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

function configuredMs(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function killTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (!child.pid) return;
  if (process.platform !== "win32") {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {}
  }
  try {
    child.kill(signal);
  } catch {}
}

export function folderToolShell(args: string[], native: boolean, paths = { helper: GUEST_FOLDER_HELPER, tool: GUEST_FOLDER_TOOL, off: GUEST_FOLDER_TOOL_OFF, node: "node" }): string {
  const viaNode = "exec " + [paths.node, paths.helper, ...args].map(shellQuote).join(" ");
  if (!native) return viaNode;
  const viaTool = [paths.tool, ...args].map(shellQuote).join(" ");
  return `if test -x ${shellQuote(paths.tool)} && ! test -e ${shellQuote(paths.off)}; then ${viaTool}; c=$?; if test $c -le ${FOLDER_TOOL_DOMAIN_FAILURE}; then exit $c; fi; echo "folder tool stopped with exit $c; this call runs on node" >&2; fi; ${viaNode}`;
}

function attempt(command: string, args: string[], input: string, options: FolderOptions, native: boolean): Promise<Attempt> {
  if (options.signal?.aborted) return Promise.resolve({ kind: "failed", error: new Error("Working folder synchronization was cancelled") });
  return new Promise((settle) => {
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], detached: process.platform !== "win32" });
    let error = "",
      receipt = "",
      settled = false,
      aborted = false,
      timedOut = "";
    let totalTimer: NodeJS.Timeout | undefined;
    let stallTimer: NodeJS.Timeout | undefined;
    let killGrace: NodeJS.Timeout | undefined;
    const timeoutMs = options.timeoutMs ?? configuredMs("LATERDOG_FOLDER_TIMEOUT_MS", DEFAULT_FOLDER_TIMEOUT_MS);
    const stallMs = options.stallMs ?? configuredMs("LATERDOG_FOLDER_STALL_MS", DEFAULT_FOLDER_STALL_MS);
    const terminate = () => {
      killTree(child, "SIGTERM");
      if (!killGrace) {
        killGrace = setTimeout(() => killTree(child, "SIGKILL"), KILL_GRACE_MS);
        killGrace.unref();
      }
    };
    const armStall = () => {
      if (stallTimer) clearTimeout(stallTimer);
      if (stallMs <= 0) return;
      stallTimer = setTimeout(() => {
        if (!timedOut) timedOut = `${FOLDER_TIMEOUT_PREFIX} after ${Math.max(1, Math.round(stallMs / 1000))} s without progress`;
        terminate();
      }, stallMs);
      stallTimer.unref();
    };
    if (timeoutMs > 0) {
      totalTimer = setTimeout(() => {
        if (!timedOut) timedOut = `${FOLDER_TIMEOUT_PREFIX} after ${Math.max(1, Math.round(timeoutMs / 1000))} s`;
        terminate();
      }, timeoutMs);
      totalTimer.unref();
    }
    armStall();
    const onAbort = () => {
      aborted = true;
      terminate();
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    const finish = (result: Attempt) => {
      if (!settled) {
        settled = true;
        if (totalTimer) clearTimeout(totalTimer);
        if (stallTimer) clearTimeout(stallTimer);
        if (killGrace) clearTimeout(killGrace);
        options.signal?.removeEventListener("abort", onAbort);
        settle(result);
      }
    };
    child.stdout.on("data", (bytes) => {
      receipt = (receipt + bytes.toString()).slice(-4096);
    });
    child.stderr.on("data", (bytes) => {
      const diagnostic = bytes.toString();
      if (diagnostic.includes("folder-progress")) {
        armStall();
        options.onProgress?.();
      }
      error = (error + diagnostic.replaceAll("folder-progress\n", "")).slice(-8192);
    });
    child.once("error", (failure) => {
      finish(native && !aborted && !timedOut && !options.signal?.aborted ? { kind: "unusable", reason: failure.message } : { kind: "failed", error: failure });
    });
    child.stdin.on("error", () => {});
    child.once("close", (code, signal) => {
      if (timedOut) {
        finish({ kind: "failed", error: new Error(timedOut) });
        return;
      }
      if (aborted || options.signal?.aborted) {
        finish({ kind: "failed", error: new Error("Working folder synchronization was cancelled") });
        return;
      }
      if (native && (signal !== null || (code ?? 0) > FOLDER_TOOL_DOMAIN_FAILURE)) {
        finish({ kind: "unusable", reason: `exit ${code ?? signal}: ${error.trim().slice(-400)}` });
        return;
      }
      if (code !== 0) {
        finish({ kind: "failed", error: new Error(error.trim() || "Working folder synchronization did not complete") });
        return;
      }
      try {
        const r = JSON.parse(receipt);
        if (!r.revision || !r.manifest) throw new Error();
        finish({ kind: "done", receipt: r });
      } catch {
        finish({ kind: "failed", error: new Error("Guest returned an invalid working folder receipt") });
      }
    });
    child.stdin.end(input);
  });
}

export async function runFolderCommand(action: "hydrate" | "checkpoint", binding: EngineWorkFolder, options: FolderOptions = {}): Promise<FolderReceipt> {
  const input = JSON.stringify({ grant: binding.grant, aliases: binding.aliases, linkProjects: binding.linkProjects });
  const args = [action, binding.path, ...(options.state ? [options.state] : [])];
  let lockDir: string | undefined;
  try {
    lockDir = guestFolderDir(binding.path, options.state ?? ENGINE_FOLDER_STATE);
  } catch {}
  const tryReclaim = async (): Promise<boolean> => {
    if (!lockDir || !existsSync(lockDir)) return false;
    const reclaimOptions = options.maxHoldMs !== undefined ? { maxHoldMs: options.maxHoldMs } : undefined;
    const result = await (options.reclaim ?? reclaimStaleLock)(lockDir, binding.path, reclaimOptions);
    if (result.status === "reclaimed") {
      process.stderr.write(`reclaimed stale working folder checkout lock on ${binding.path} (pid ${result.holder.pid}, ${result.holder.program})\n`);
      return true;
    }
    return false;
  };
  const executeOnce = async (): Promise<FolderReceipt> => {
    if (options.native) {
      const first = await attempt(options.native, args, input, options, true);
      if (first.kind === "done") return first.receipt;
      if (first.kind === "failed") throw first.error;
      process.stderr.write(`folder tool could not run (${first.reason}); this call runs on node\n`);
    }
    const fallback = await attempt(process.execPath, [options.entry ?? GUEST_FOLDER_HELPER, ...args], input, options, false);
    if (fallback.kind === "done") return fallback.receipt;
    throw fallback.kind === "failed" ? fallback.error : new Error(fallback.reason);
  };
  await tryReclaim();
  try {
    return await executeOnce();
  } catch (error) {
    if (error instanceof Error && error.message.includes(BUSY_PREFIX) && !options.signal?.aborted && await tryReclaim()) {
      return await executeOnce();
    }
    if (lockDir && existsSync(lockDir) && error instanceof Error && error.message.includes(FOLDER_TIMEOUT_PREFIX)) {
      const holder = readHolder(lockDir);
      if (holder && !pidAlive(holder.pid)) removeHolder(lockDir, holder.pid);
    }
    throw error;
  }
}
