import { noteDiagnostic } from "./diagnostics-journal.ts";
import type { ComputerJob, ComputerJobEnd } from "./computer-jobs.ts";

const WRAPPERS = new Set(["env", "exec", "nohup", "nice", "setsid", "sudo", "time", "timeout", "command", "stdbuf", "ionice"]);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

export function commandProgram(command: string): string {
  for (const segment of command.split(/&&|\|\||[;|&\n]/)) {
    const words = segment.trim().replace(/^[({\s]+/, "").split(/\s+/).filter(Boolean);
    let index = 0;
    let skipping = false;
    for (; index < words.length; index++) {
      const word = words[index]!;
      if (ASSIGNMENT.test(word)) continue;
      if (word === "cd" || word === "source" || word === ".") { skipping = true; break; }
      if (WRAPPERS.has(word) || word.startsWith("-") || /^\d+[smhd]?$/.test(word)) continue;
      break;
    }
    if (skipping || index >= words.length) continue;
    const word = words[index]!.replace(/^['"]|['"]$/g, "");
    const name = (word.split("/").at(-1) ?? "").replace(/[^A-Za-z0-9._+-]/g, "").slice(0, 40);
    if (name) return name;
  }
  return "unknown";
}

export function noteJobStarted(job: ComputerJob): void {
  noteDiagnostic("job.started", {
    botId: job.botId,
    threadId: job.threadId,
    fields: { id: job.id, program: commandProgram(job.command), computerId: job.computerId ?? null },
  });
}

export function noteJobFinished(job: ComputerJob, end: ComputerJobEnd): void {
  noteDiagnostic("job.finished", {
    botId: job.botId,
    threadId: job.threadId,
    fields: {
      id: job.id,
      program: commandProgram(job.command),
      how: end.how,
      exitCode: end.exitCode ?? null,
      ms: Math.max(0, Math.round(end.at - job.startedAt)),
      ...(end.stop ? { stop: end.stop } : {}),
      ...(end.restarted ? { restarted: true } : {}),
    },
  });
}
