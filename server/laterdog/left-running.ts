import { randomBytes } from "node:crypto";
import { noteDiagnostic } from "./diagnostics-journal.ts";

export const EXEC_MARK = "LATERDOG_EXEC_MARK";
const MARK_VALUE = /^[0-9a-f]{8,32}$/;
const SHOWN_PROCESSES = 6;
const SHOWN_COMMAND_CHARS = 160;
const COMMAND_CHARS = 200;
const NAMES_CHARS = 160;
const ENCODED_VALUE = /printf %s '[A-Za-z0-9+/=]+'?/g;

export interface LeftProcess {
  pid: number;
  command: string;
}

export interface LeftRunning {
  via: "exec" | "run";
  computer: string;
  command: string;
  processes: LeftProcess[];
  runId?: string;
}

export function newExecMark(): string {
  return randomBytes(6).toString("hex");
}

const begin = (mark: string) => `@@laterdog-left-running ${mark}@@`;
const end = (mark: string) => `@@laterdog-left-running-end ${mark}@@`;

function checkedMark(variable: string, mark: string): void {
  if (!/^[A-Z][A-Z0-9_]*$/.test(variable) || !MARK_VALUE.test(mark)) throw new Error("a left-running mark is a variable name and 8 to 32 hex digits");
}

export function leftRunningProbe(variable: string, mark: string): string {
  checkedMark(variable, mark);
  const entry = `${variable}=${mark}`;
  return [
    `ld_left=$(grep -l -a -F -e '${entry}' /proc/[0-9]*/environ 2>/dev/null | while IFS= read -r f; do`,
    `p=\${f%/environ}; q=\${p#/proc/};`,
    `tr '\\0' '\\n' < "$f" 2>/dev/null | grep -qx '${entry}' || continue;`,
    `s=$(sed 's/.*) //' "$p/stat" 2>/dev/null | cut -c1); [ "$s" = Z ] && continue;`,
    `c=$(tr '\\0\\t\\n\\r' '    ' < "$p/cmdline" 2>/dev/null | cut -c1-${COMMAND_CHARS}); [ -n "$c" ] || continue;`,
    `printf '%s\\t%s\\n' "$q" "$c"; done);`,
    `[ -n "$ld_left" ] && printf '\\n%s\\n%s\\n%s\\n' '${begin(mark)}' "$ld_left" '${end(mark)}' >&2`,
  ].join(" ");
}

export function watchLeftRunning(command: string, mark: string): string {
  checkedMark(EXEC_MARK, mark);
  return `(\nexport ${EXEC_MARK}=${mark}\n${command}\n)\nld_rc=$?\n${leftRunningProbe(EXEC_MARK, mark)}\nexit $ld_rc`;
}

export function takeLeftRunning(stderr: string, mark: string): { stderr: string; processes: LeftProcess[] } {
  const opening = `\n${begin(mark)}\n`;
  const closing = `\n${end(mark)}\n`;
  const at = stderr.lastIndexOf(opening);
  if (at < 0 || !stderr.endsWith(closing) || at + opening.length > stderr.length - closing.length) return { stderr, processes: [] };
  return { stderr: stderr.slice(0, at), processes: processLines(stderr.slice(at + opening.length, stderr.length - closing.length)) };
}

export function processLines(text: string): LeftProcess[] {
  const processes: LeftProcess[] = [];
  for (const line of text.split("\n")) {
    const tab = line.indexOf("\t");
    const pid = Number(line.slice(0, tab));
    const command = line.slice(tab + 1).trim().replace(ENCODED_VALUE, "printf %s ‹encoded›");
    if (tab > 0 && Number.isSafeInteger(pid) && pid > 1 && command) processes.push({ pid, command });
  }
  return processes;
}

export function stillRunningScript(pids: readonly number[]): string {
  const list = pids.filter((pid) => Number.isSafeInteger(pid) && pid > 1).join(" ");
  return `for p in ${list}; do c=$(tr '\\0\\t\\n\\r' '    ' < /proc/$p/cmdline 2>/dev/null | cut -c1-${COMMAND_CHARS}); [ -n "$c" ] && printf '%s\\t%s\\n' "$p" "$c"; done; true`;
}

const base = (word: string) => (word.split("/").at(-1) ?? "").replace(/[^A-Za-z0-9._+-]/g, "").slice(0, 40);

export function processName(command: string): string {
  const [program = "", next] = command.trim().split(/\s+/);
  const name = base(program) || "unknown";
  const target = next && !next.startsWith("-") ? base(next) : "";
  return target ? `${name} ${target}` : name;
}

export function processNames(processes: readonly LeftProcess[]): string {
  return [...new Set(processes.map((entry) => processName(entry.command)))].join(", ").slice(0, NAMES_CHARS);
}

function listed(processes: readonly LeftProcess[]): string {
  const shown = processes.slice(0, SHOWN_PROCESSES).map((entry) => {
    const command = entry.command.length > SHOWN_COMMAND_CHARS ? `${entry.command.slice(0, SHOWN_COMMAND_CHARS)}…` : entry.command;
    return `${command} (pid ${entry.pid})`;
  });
  const more = processes.length - shown.length;
  return shown.join("; ") + (more > 0 ? `; and ${more} more` : "");
}

const SLEEPS = "Nothing keeps your cloud computer awake for them: after about 10 minutes with no commands and no one watching its screen (5 on a trial) it goes to sleep, and they stop, along with any link they serve.";
const KEEP = "To keep a server, tunnel, watcher or preview link up, stop these and start it with run_on_computer instead, in the foreground (a command that keeps running, not one that starts something and returns), with outputs \"remote\" and wait_minutes 1: a run keeps the computer awake while it goes.";

export function leftRunningNote(processes: readonly LeftProcess[]): string {
  return `This command returned but left ${processes.length === 1 ? "this" : "these"} running in the background: ${listed(processes)}. ${SLEEPS} ${KEEP} Tell the person how long anything you share stays up.`;
}

export function runLeftRunningNote(processes: readonly LeftProcess[]): string {
  return `The command finished but left ${processes.length === 1 ? "this" : "these"} running: ${listed(processes)}. ${SLEEPS} To keep one up, run it in the foreground with run_on_computer, not through a command that starts it and returns.`;
}

type LeftListener = (found: LeftRunning, who: { botId?: string; threadId?: string }) => void;
const listeners = new Set<LeftListener>();

export function onLeftRunning(listener: LeftListener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function noteLeftRunning(found: LeftRunning, who: { botId?: string; threadId?: string }): void {
  if (!found.processes.length) return;
  for (const listener of listeners) listener(found, who);
  noteDiagnostic("computer.left-running", {
    ...(who.botId ? { botId: who.botId } : {}),
    ...(who.threadId ? { threadId: who.threadId } : {}),
    note: found.via === "exec" ? "an exec command returned and left processes running outside any run" : "a run finished and left processes running",
    fields: {
      via: found.via,
      computer: found.computer.slice(0, 80),
      count: found.processes.length,
      names: processNames(found.processes),
      command: found.command.replace(/\s+/g, " ").trim().slice(0, 160),
      ...(found.runId ? { runId: found.runId } : {}),
    },
  });
}
