import { readFileSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { SIZED_TOOLS, sizedBytes } from "../hooks/hook-answer.ts";
import type { HomeSpace, SpaceLevel } from "./disk-budget.ts";
import { diskHeavyKind, segments } from "./heavy-commands.ts";
import { commandText, commandWords } from "./home-signals.ts";
import { quotaWords, sizeWords } from "./space-checks.ts";

const ONLY_READ_OR_FREE = new Set([
  "ls", "cat", "head", "tail", "less", "more", "grep", "egrep", "fgrep", "rg", "find", "du", "df", "wc", "stat", "file",
  "pwd", "echo", "printf", "which", "type", "ps", "pgrep", "kill", "rm", "rmdir", "cd", "true", "false", "test", "[",
  "uniq", "cut", "tr", "jq", "date", "whoami", "id", "uname", "env", "lsof", "free", "uptime", "basename",
  "dirname", "realpath", "readlink", "sleep", "tree", "diff", "cmp", "md5sum", "sha256sum", "sha1sum",
]);

const GIT_READS = new Set([
  "status", "log", "diff", "show", "rev-parse", "ls-files", "ls-tree", "ls-remote", "blame", "describe", "shortlog",
  "cat-file", "grep", "clean", "prune", "count-objects", "help", "version", "--version", "show-ref",
]);
const GIT_GLOBAL_WITH_VALUE = new Set(["-C", "-c"]);

function gitOnlyReads(args: readonly string[]): boolean {
  let at = 0;
  while (at < args.length && args[at]!.startsWith("-") && args[at] !== "--version") at += GIT_GLOBAL_WITH_VALUE.has(args[at]!) ? 2 : 1;
  const [sub, ...rest] = args.slice(at);
  if (sub === undefined || GIT_READS.has(sub)) return true;
  const flagsOnly = rest.every((arg) => arg.startsWith("-"));
  if (sub === "branch" || sub === "tag") return flagsOnly || rest.some((arg) => ["-d", "-D", "--delete"].includes(arg));
  if (sub === "remote") return flagsOnly || rest[0] === "show" || rest[0] === "get-url";
  if (sub === "config") return rest.some((arg) => ["--get", "--get-all", "--get-regexp", "--list", "-l"].includes(arg));
  if (sub === "stash" || sub === "worktree" || sub === "reflog") return rest.length === 0 || ["list", "show", "prune"].includes(rest[0]!);
  return false;
}

function packagesOnlyFree([sub, ...rest]: readonly string[]): boolean {
  return (sub === "store" && (rest[0] === "prune" || rest[0] === "path"))
    || (sub === "cache" && (rest[0] === "clean" || rest[0] === "verify"))
    || sub === "ls" || sub === "list" || sub === "why";
}

const XARGS_WITH_VALUE = new Set(["-I", "-L", "-n", "-P", "-s", "-d", "-E", "-a"]);
const FIND_RUNS = new Set(["-exec", "-execdir", "-ok", "-okdir"]);
const FIND_WRITES = new Set(["-fprint", "-fprint0", "-fprintf", "-fls"]);
const SED_WRITES = /(?:^|[;{}\s/0-9$])[wW]\s*\S/;

function xargsCommand(args: readonly string[]): string[] {
  let at = 0;
  while (at < args.length && args[at]!.startsWith("-")) at += XARGS_WITH_VALUE.has(args[at]!) ? 2 : 1;
  return args.slice(at);
}

function findOnlyReadsOrFrees(args: readonly string[]): boolean {
  for (let at = 0; at < args.length; at += 1) {
    if (FIND_WRITES.has(args[at]!)) return false;
    if (!FIND_RUNS.has(args[at]!)) continue;
    const end = args.findIndex((arg, index) => index > at && (arg === ";" || arg === "\\;" || arg === "+"));
    const run = args.slice(at + 1, end === -1 ? args.length : end);
    if (!partOnlyReadsOrFrees(run)) return false;
    at = end === -1 ? args.length : end;
  }
  return true;
}

function partOnlyReadsOrFrees([head, ...args]: readonly string[]): boolean {
  if (!head) return true;
  if (head === "git") return gitOnlyReads(args);
  if (head === "pnpm" || head === "npm" || head === "yarn") return packagesOnlyFree(args);
  if (head === "sed") return !args.some((arg) => arg.startsWith("-i") || arg.startsWith("--in-place") || (!arg.startsWith("-") && SED_WRITES.test(arg)));
  if (head === "sort") return !args.some((arg) => /^-[a-zA-Z]*o/.test(arg) || arg.startsWith("--output"));
  if (head === "xargs") return partOnlyReadsOrFrees(commandWords(xargsCommand(args).join(" ")));
  if (head === "find") return findOnlyReadsOrFrees(args);
  return ONLY_READ_OR_FREE.has(head);
}

function unquoted(command: string): string {
  return command.replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, "\"\"");
}

const REDIRECT = />>?\|?\s*([^\s;|()<>]*)/g;
const NOWHERE = new Set(["/dev/null", "/dev/stdout", "/dev/stderr"]);

export function writesOnHome(command: string): boolean {
  const plain = unquoted(commandText(command));
  for (const found of plain.matchAll(REDIRECT)) {
    const target = found[1] ?? "";
    if (target.startsWith("&") || NOWHERE.has(target)) continue;
    return true;
  }
  return /(?:^|[\s|;&(])tee(?:\s|$)/.test(plain);
}

export interface FloorScene {
  computers: boolean;
  chatBytes?: () => number | null;
  fileBytes?: (path: string) => number;
  fileText?: (path: string) => string | null;
  elsewhere?: (path: string) => boolean;
}

export interface FloorVerdict {
  level: SpaceLevel;
  allowanceLeft: number;
  quotaBytes: number;
  chatBytes: number | null;
}

export const GROWTH_TOOLS: readonly string[] = SIZED_TOOLS;
export const SPACE_ONLY_TOOLS: readonly string[] = ["apply_patch"];
const TEXT_READ_MAX_BYTES = 8 * 1024 * 1024;

function computerLine(scene: FloorScene, what: string): string {
  return scene.computers ? ` ${what} on your own cloud computer with run_on_computer.` : "";
}

function refuseLine(kind: string, scene: FloorScene): string {
  return scene.computers
    ? `later.dog refused this: the home's disk is short of space, so ${kind} cannot run here now. Run it on your own cloud computer with run_on_computer (folder and command), which keeps installed packages there between runs.`
    : `later.dog refused this: the home's disk is short of space, so ${kind} cannot run here now. Do the rest of the work without it, and say what is waiting on it.`;
}

const STILL_WORKS = "Reading files, git status, log and diff, and removing what you made and no longer need still work.";
const KEEP_THEIR_WORK = "Do not remove the person's work to make room.";

function floorLine(scene: FloorScene): string {
  return `later.dog refused this: the home's disk is nearly full, so shell commands that write files there are paused. ${STILL_WORKS}${computerLine(scene, "Run work that writes files")} ${KEEP_THEIR_WORK}`;
}

function quotaLine(kind: string, chatBytes: number, quotaBytes: number, scene: FloorScene): string {
  const next = scene.computers
    ? "Run it on your own cloud computer with run_on_computer (folder and command), or remove what this chat made and no longer needs."
    : "Remove what this chat made and no longer needs, or do the rest of the work without it and say what is waiting on it.";
  return `later.dog refused this: ${quotaWords(chatBytes, quotaBytes)}, so ${kind} cannot run here now. ${next} ${KEEP_THEIR_WORK}`;
}

function growthLine(growth: number, verdict: FloorVerdict, scene: FloorScene): string | null {
  if (growth <= 0) return null;
  if (growth > verdict.allowanceLeft) {
    return `later.dog refused this: it adds ${sizeWords(growth)} and the home's disk is nearly full, with ${sizeWords(verdict.allowanceLeft)} of work space left. Remove what you made and no longer need, or make the file smaller.${computerLine(scene, "Write large files")} ${KEEP_THEIR_WORK}`;
  }
  if (verdict.level === "full" && verdict.chatBytes !== null && verdict.chatBytes + growth > verdict.quotaBytes) {
    return `later.dog refused this: it adds ${sizeWords(growth)} and ${quotaWords(verdict.chatBytes, verdict.quotaBytes)}. Remove what you made and no longer need, or make the file smaller.${computerLine(scene, "Write large files")} ${KEEP_THEIR_WORK}`;
  }
  return null;
}

export function diskFloorRefusal(command: string, verdict: FloorVerdict, scene: FloorScene): string | null {
  if (verdict.level === "full") {
    const parts = segments(commandText(command)).map(commandWords);
    if (!writesOnHome(command) && parts.every(partOnlyReadsOrFrees)) return null;
    return floorLine(scene);
  }
  const chatBytes = verdict.chatBytes;
  const overQuota = chatBytes !== null && chatBytes >= verdict.quotaBytes;
  if (verdict.level !== "tight" && !overQuota) return null;
  const kind = diskHeavyKind(command);
  if (!kind) return null;
  return verdict.level === "tight" || chatBytes === null ? refuseLine(kind, scene) : quotaLine(kind, chatBytes, verdict.quotaBytes, scene);
}

const textBytes = (value: unknown) => (typeof value === "string" ? Buffer.byteLength(value) : sizedBytes(value) ?? 0);

function presentBytes(path: string): number {
  try {
    const info = statSync(path);
    return info.isFile() ? info.size : 0;
  } catch {
    return 0;
  }
}

function presentText(path: string): string | null {
  try {
    return statSync(path).size <= TEXT_READ_MAX_BYTES ? readFileSync(path, "utf8") : null;
  } catch {
    return null;
  }
}

function occurrences(text: string | null, needle: string): number {
  if (text === null || !needle) return 1;
  let count = 0;
  for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + needle.length)) count += 1;
  return Math.max(1, count);
}

function editGrowth(edit: Record<string, unknown>, text: () => string | null): number {
  const each = textBytes(edit.new_string) - textBytes(edit.old_string);
  if (each <= 0 || edit.replace_all !== true) return each;
  return each * occurrences(text(), typeof edit.old_string === "string" ? edit.old_string : "");
}

function patchInputGrowth(input: Record<string, unknown>): number {
  for (const value of [input.patch, input.input, input.command, input.content]) {
    const parts = Array.isArray(value) ? value : [value];
    const unread = parts.map(sizedBytes).filter((bytes): bytes is number => bytes !== null);
    if (unread.length) return unread.reduce((sum, bytes) => sum + bytes, 0);
    const text = parts.filter((part): part is string => typeof part === "string").join("\n");
    if (/^\*\*\* Begin Patch|^(?:\+\+\+|---|@@)/m.test(text)) return patchGrowth(text);
  }
  return 0;
}

export function patchGrowth(patch: string): number {
  let growth = 0;
  for (const line of patch.split("\n")) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) growth += Buffer.byteLength(line);
    else if (line.startsWith("-")) growth -= Buffer.byteLength(line);
  }
  return growth;
}

export function writeGrowth(payload: Record<string, unknown>, scene: Pick<FloorScene, "fileBytes" | "fileText"> = {}): number | null {
  const tool = typeof payload.tool_name === "string" ? payload.tool_name : "";
  if (!GROWTH_TOOLS.includes(tool)) return null;
  const input = payload.tool_input && typeof payload.tool_input === "object" ? payload.tool_input as Record<string, unknown> : {};
  const raw = typeof input.file_path === "string" ? input.file_path : typeof input.notebook_path === "string" ? input.notebook_path : "";
  const base = typeof payload.cwd === "string" ? payload.cwd : "/";
  const path = raw ? (isAbsolute(raw) ? raw : resolve(base, raw)) : "";
  const text = () => (path ? (scene.fileText ?? presentText)(path) : null);
  if (tool === "Write") return textBytes(input.content) - (path ? (scene.fileBytes ?? presentBytes)(path) : 0);
  if (tool === "Edit") return editGrowth(input, text);
  if (tool === "MultiEdit") {
    const edits = Array.isArray(input.edits) ? input.edits.filter((edit): edit is Record<string, unknown> => Boolean(edit) && typeof edit === "object") : [];
    let read: string | null | undefined;
    return edits.reduce((sum, edit) => sum + editGrowth(edit, () => (read === undefined ? (read = text()) : read)), 0);
  }
  if (tool === "NotebookEdit") return input.edit_mode === "delete" ? 0 : textBytes(input.new_source);
  return patchInputGrowth(input);
}

export function writeLandsAt(payload: Record<string, unknown>): string {
  const input = payload.tool_input && typeof payload.tool_input === "object" ? payload.tool_input as Record<string, unknown> : {};
  const raw = typeof input.file_path === "string" ? input.file_path : typeof input.notebook_path === "string" ? input.notebook_path : "";
  const base = typeof payload.cwd === "string" ? payload.cwd : "";
  if (!raw) return base;
  return isAbsolute(raw) ? resolve(raw) : resolve(base || "/", raw);
}

export function homeWriteGrowth(payload: Record<string, unknown>, scene: Pick<FloorScene, "fileBytes" | "fileText" | "elsewhere"> = {}): number | null {
  if (!GROWTH_TOOLS.includes(String(payload.tool_name ?? ""))) return null;
  const target = writeLandsAt(payload);
  return target && scene.elsewhere?.(target) ? 0 : writeGrowth(payload, scene);
}

export function insideMounts(mounts: readonly string[]): (path: string) => boolean {
  return (path) => mounts.some((mount) => path === mount || path.startsWith(`${mount}/`));
}

export function floorVerdict(space: HomeSpace, chatBytes: number | null): FloorVerdict {
  return { level: space.level, allowanceLeft: space.allowanceLeft, quotaBytes: space.quotaBytes, chatBytes };
}

export function diskFloorDecision(payload: Record<string, unknown>, verdict: FloorVerdict, scene: FloorScene): Record<string, unknown> | null {
  const growth = homeWriteGrowth(payload, scene);
  let why: string | null = null;
  if (growth !== null) why = growthLine(growth, verdict, scene);
  else if (payload.tool_name === "Bash") {
    const input = payload.tool_input;
    const command = input && typeof input === "object" ? (input as Record<string, unknown>).command : undefined;
    if (typeof command === "string") why = diskFloorRefusal(command, verdict, scene);
  }
  return why ? { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: why } : null;
}

export function homeFloorDecision(payload: Record<string, unknown>, space: HomeSpace | null, scene: FloorScene): Record<string, unknown> | null {
  if (!space) return null;
  const tool = typeof payload.tool_name === "string" ? payload.tool_name : "";
  if (tool !== "Bash" && !GROWTH_TOOLS.includes(tool)) return null;
  return diskFloorDecision(payload, floorVerdict(space, scene.chatBytes?.() ?? null), scene);
}

export const FLOOR_SENTENCE = "My Cloud is nearly full. later.dog has cleared everything it safely can; the rest is your dogs' work. Open Storage to choose what to remove.";

export function floorWatch() {
  let held = false;
  return {
    climbed(run: { held: boolean }): void { held = run.held; },
    warning(space: HomeSpace | null): string | null { return held && space?.level === "full" ? FLOOR_SENTENCE : null; },
  };
}
