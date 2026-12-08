import { spawn } from "node:child_process";
import type { EngineWorkFolder } from "./engine-folder-sync.ts";

export const GUEST_FOLDER_HELPER = "/home/dog/.laterdog-engine/work-folders/helper.mjs";
export const GUEST_FOLDER_TOOL = "/home/dog/.laterdog-engine/work-folders/helper-native";
export const GUEST_FOLDER_TOOL_OFF = "/home/dog/.laterdog-engine/work-folders/helper-native.off";
export const FOLDER_TOOL_DOMAIN_FAILURE = 1;

type FolderReceipt = { revision: string; manifest: string; changed: boolean; phasesMs?: unknown };
type FolderOptions = { entry?: string; state?: string; signal?: AbortSignal; onProgress?: () => void; native?: string };
type Attempt = { kind: "done"; receipt: FolderReceipt } | { kind: "failed"; error: Error } | { kind: "unusable"; reason: string };

const shellQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

export function folderToolShell(args: string[], native: boolean, paths = { helper: GUEST_FOLDER_HELPER, tool: GUEST_FOLDER_TOOL, off: GUEST_FOLDER_TOOL_OFF, node: "node" }): string {
  const viaNode = "exec " + [paths.node, paths.helper, ...args].map(shellQuote).join(" ");
  if (!native) return viaNode;
  const viaTool = [paths.tool, ...args].map(shellQuote).join(" ");
  return `if test -x ${shellQuote(paths.tool)} && ! test -e ${shellQuote(paths.off)}; then ${viaTool}; c=$?; if test $c -le ${FOLDER_TOOL_DOMAIN_FAILURE}; then exit $c; fi; echo "folder tool stopped with exit $c; this call runs on node" >&2; fi; ${viaNode}`;
}

function attempt(command: string, args: string[], input: string, options: FolderOptions, native: boolean): Promise<Attempt> {
  return new Promise((settle) => {
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], signal: options.signal });
    let error = "",
      receipt = "",
      settled = false;
    const finish = (result: Attempt) => {
      if (!settled) {
        settled = true;
        settle(result);
      }
    };
    child.stdout.on("data", (bytes) => {
      receipt = (receipt + bytes.toString()).slice(-4096);
    });
    child.stderr.on("data", (bytes) => {
      const diagnostic = bytes.toString();
      if (diagnostic.includes("folder-progress")) options.onProgress?.();
      error = (error + diagnostic.replaceAll("folder-progress\n", "")).slice(-8192);
    });
    child.once("error", (failure) => {
      finish(native && !options.signal?.aborted ? { kind: "unusable", reason: failure.message } : { kind: "failed", error: failure });
    });
    child.stdin.on("error", () => {});
    child.once("close", (code, signal) => {
      if (native && !options.signal?.aborted && (signal !== null || (code ?? 0) > FOLDER_TOOL_DOMAIN_FAILURE)) {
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
  if (options.native) {
    const first = await attempt(options.native, args, input, options, true);
    if (first.kind === "done") return first.receipt;
    if (first.kind === "failed") throw first.error;
    process.stderr.write(`folder tool could not run (${first.reason}); this call runs on node\n`);
  }
  const fallback = await attempt(process.execPath, [options.entry ?? GUEST_FOLDER_HELPER, ...args], input, options, false);
  if (fallback.kind === "done") return fallback.receipt;
  throw fallback.kind === "failed" ? fallback.error : new Error(fallback.reason);
}
