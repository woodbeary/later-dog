import type { FolderScope } from "./work-folder-locations.ts";
import { execFileSync } from "node:child_process";
import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, normalize, relative, resolve } from "node:path";
import { COMPUTER_COMMAND_MAX_CHARS, tooLongCommand } from "./computer-command.ts";
import { diskNote } from "./computer-disk.ts";
import { COMPUTER_UNCHECKED_TEXT, computerForJob, runEnd, type ComputerJob, type ComputerJobLedger } from "./computer-jobs.ts";
import { completedRemoteRun, START_UNCONFIRMED, type ComputerRuns, type RunBox, type RunOutcome, type RunRecord } from "./computer-runs.ts";
import type { DogCommands } from "./unanswered-commands.ts";
import { BAD_WAIT_TEXT, stillRunningTail, waitWindowMs } from "./run-wait.ts";
import { noteDiagnostic } from "./diagnostics-journal.ts";
import { noteLeftRunning, runLeftRunningNote } from "./left-running.ts";
import { prepareRunVault, type RunVault } from "./run-vault.ts";
import type { VaultItems } from "./vault-commands.ts";
import { maskValues } from "./vault-refs.ts";

export interface ComputerRunRequest {
  botId: string;
  body: Record<string, unknown>;
  workingFolder: string | null;
  allowedRoots: readonly string[];
  home?: string;
  active?: () => boolean;
  threadId?: string;
  maxWaitMs?: number;
  interrupted?: () => boolean;
  vault?: VaultItems;
  errand?: () => string | undefined;
}

export interface ComputerRunDeps {
  managedPath?(botId:string,path:string):string;
  managedScope?(botId: string, path: string): FolderScope | null;
  runs: ComputerRuns;
  computer(botId: string, options?: { repository?: string; wanted?: () => boolean; budgetMs?: number; expectedId?: string }): Promise<{ box: RunBox; unplaced?: true }>;
  repositoryOf?(folder: string): string | null;
  now?(): number;
  jobs?: ComputerJobLedger;
  stopJob?(threadId: string, id: string): Promise<unknown>;
  windowMs?: number;
  attachments?(box: RunBox, botId: string, threadId: string, command: string): Promise<string>;
  commands?(botId: string): DogCommands;
}

const GITHUB_REMOTE = /^(?:https:\/\/(?:[^@/]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}?)(?:\.git)?\/?$/;

export function repositoryFromRemote(remote: string): string | null {
  const match = GITHUB_REMOTE.exec(remote.trim());
  return match && !match[1].includes("..") ? match[1] : null;
}

export function repositoryOf(folder: string): string | null {
  try {
    const remote = execFileSync("git", ["-C", folder, "config", "--get", "remote.origin.url"], { encoding: "utf8", timeout: 3_000, stdio: ["ignore", "pipe", "ignore"] });
    return repositoryFromRemote(remote);
  } catch {
    return null;
  }
}

export const ATTACHMENTS_NOT_A_FOLDER = "Files attached to the chat are not a work folder. Run the command in your working folder and name the file by its path: later.dog copies it to ~/attachments on your cloud computer.";
export const WINDOW_ENDED_TEXT = "This call's time ran out while sending the folder, before the command started, so nothing was run. Call run_on_computer again with the same folder and command; the files already sent stay on the computer.";
export const STILL_STARTING_TEXT = "Your cloud computer is still starting, so nothing was run yet. Call run_on_computer again with the same folder and command to keep waiting.";
export const PERSON_WROTE_TEXT = "A new message arrived while you waited, so this call stopped waiting early; the job keeps running. Answer it, then call run_on_computer again with the run_id to keep waiting.";
export const PERSON_WROTE_UNCONFIRMED_TEXT = "A new message arrived while you waited, so this call stopped waiting early. Answer it, then call run_on_computer again with the run_id to see whether the command started.";
export const WROTE_BEFORE_START_TEXT = "A new message arrived while the folder was being sent, so the command was not started. Answer it, then call run_on_computer again with the same folder and command; the files already sent stay on the computer.";
export function stoppedWaitText(outcome: RunOutcome): string {
  const still = outcome.state === "running" && outcome.exitCode === null;
  const count = outcome.broughtBack.length;
  const brought = outcome.savedWorkFolder ? "its changes were saved in the working folder" : outcome.outputs === "remote"
    ? "its files were kept on your cloud computer"
    : `its files were brought back to your folder (${count ? `${count} changed file${count === 1 ? "" : "s"}` : "no changed files"})`;
  const job = outcome.unconfirmed ? `The command is not confirmed as started (run_id ${outcome.id}), and a Stop from the person stops it too.` : still ? `The job had not finished (run_id ${outcome.id}), and a Stop from the person stops it too.` : outcome.state === "finished" ? `The job finished with exit code ${outcome.exitCode} (run_id ${outcome.id}) and ${brought}.` : outcome.exitCode !== null ? `The job had finished with exit code ${outcome.exitCode} (run_id ${outcome.id}); its files were not brought back.` : `The job stopped on your cloud computer (run_id ${outcome.id}).`;
  return `The wait ended because this turn was stopped. ${job} Call run_on_computer with that run_id to check on it later.`;
}
const ENDED_TEXT = "This turn ended before the command started on the cloud computer, so nothing was run.";
const checkFirst = (id: string) => `Call run_on_computer with run_id ${id} to check on that command before running it again.`;
const endedText = (id: string | undefined) => id ? `This turn ended. ${checkFirst(id)}` : ENDED_TEXT;
const inside = (path: string, root: string) => { const rel = relative(root, path); return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel)); };

export function allowedFolder(requested: string, request: Pick<ComputerRunRequest, "workingFolder" | "allowedRoots" | "home">): string | null {
  const home = request.home ?? homedir();
  const folder = normalize(resolve(requested || request.workingFolder || ""));
  if (!requested && !request.workingFolder) return null;
  try { if (!lstatSync(folder).isDirectory()) return null; } catch { return null; }
  if (request.allowedRoots.some((root) => inside(folder, root))) return folder;
  const top = relative(home, folder).split("/")[0];
  return inside(folder, home) && top !== "" && !top.startsWith(".") ? folder : null;
}

export function outcomeText(outcome: RunOutcome): string {
  const lines: string[] = [];
  if (outcome.unconfirmed) lines.push(`Not confirmed as started on your cloud computer (run_id ${outcome.id}).`);
  else if (outcome.state === "running" && outcome.exitCode !== null) lines.push(`Finished on your cloud computer with exit code ${outcome.exitCode} (run_id ${outcome.id}); its files are still there.`);
  else if (outcome.state === "running") lines.push(`Still running on your cloud computer (run_id ${outcome.id}).`);
  else if (outcome.state === "failed") lines.push(`Stopped on your cloud computer (run_id ${outcome.id}).`);
  else lines.push(`Finished on your cloud computer with exit code ${outcome.exitCode} (run_id ${outcome.id}).`);
  if (outcome.sentFiles) lines.push(`Sent ${outcome.sentFiles} changed file(s), ${Math.max(1, Math.round(outcome.sentBytes / 1024))} KB.`);
  if (outcome.savedWorkFolder) lines.push("Changes were saved in the working folder.");
  else if (outcome.outputs === "remote") lines.push("Files were kept on your cloud computer under its normal storage lifetime. Read or reuse them there.");
  else if (outcome.broughtBack.length) lines.push(`Brought back ${outcome.broughtBack.length} file(s): ${outcome.broughtBack.slice(0, 20).join(", ")}${outcome.broughtBack.length > 20 ? ", …" : ""}.`);
  else if (outcome.state === "finished") lines.push("It changed no files here.");
  if (outcome.note) lines.push(outcome.note);
  if (outcome.disk) lines.push(diskNote(outcome.disk));
  const stillGoing = outcome.state === "running" && outcome.exitCode === null;
  lines.push("", "Output (end):", (stillGoing ? stillRunningTail(outcome.output.trim()) : outcome.output.trim()) || "(none)");
  return lines.join("\n");
}

export async function handleComputerRun(request: ComputerRunRequest, deps: ComputerRunDeps): Promise<{ status: number; text?: string; failed?: boolean; error?: string }> {
  const runId = typeof request.body.run_id === "string" ? request.body.run_id.trim() : "";
  const command = typeof request.body.command === "string" ? request.body.command.trim() : "";
  const record = runId ? deps.runs.record(request.botId, runId) : null;
  if (runId && !record) return { status: 404, error: `No run ${runId} for this dog.` };
  const outputs = request.body.outputs;
  if (outputs !== undefined && outputs !== "home" && outputs !== "remote") return { status: 400, error: 'outputs must be "home" or "remote".' };
  if (record && outputs !== undefined && outputs !== (record.outputs ?? "home")) return { status: 409, error: "This run's output location was fixed when it started." };
  if (!record && !command) return { status: 400, error: "Give a command to run, or the run_id of a run that is still going." };
  if (command.length > COMPUTER_COMMAND_MAX_CHARS) return { status: 400, error: tooLongCommand(command.length) };
  const handed: RunVault = record ? { ok: true, secrets: [] } : prepareRunVault(request.body, request.vault);
  if (!handed.ok) return { status: handed.status, error: handed.error };
  const requested = typeof request.body.folder === "string" ? request.body.folder : "";
  const candidate = requested || request.workingFolder;
  const resolveAssigned = (path: string) => deps.managedPath?.(request.botId, resolve(path)) ?? resolve(path);
  const selected = candidate && isAbsolute(candidate) ? resolveAssigned(candidate) : null;
  const managedFolder = record?.managedFolder ?? (!record && selected ? deps.managedScope?.(request.botId, selected) : null);
  if (!record && deps.managedScope && (!managedFolder || !selected || !request.allowedRoots.some(root => inside(selected, resolveAssigned(root))) && !managedFolder.id.startsWith("project-"))) {
    return { status: 403, error: /\/attachments\/?$/.test(requested) ? ATTACHMENTS_NOT_A_FOLDER : "Choose a work folder assigned to this conversation or a project shared with this dog." };
  }
  const folder = record ? record.folder : managedFolder ? selected : allowedFolder(requested, request);
  if (!folder) return { status: 400, error: "Pass folder: an existing project folder in the home, such as your working folder." };
  const subdir = typeof request.body.subdir === "string" ? request.body.subdir : undefined;
  if (subdir && !inside(join(folder, subdir), folder)) return { status: 400, error: "subdir must be inside folder." };
  const asked = waitWindowMs(request.body.wait_minutes, request.maxWaitMs);
  if (asked === null) return { status: 400, error: BAD_WAIT_TEXT };
  const windowMs = deps.windowMs === undefined ? asked : Math.min(deps.windowMs, asked);
  const stopped = () => Boolean(request.active && !request.active());
  const wrote = () => Boolean(request.interrupted?.());
  const threadId = request.threadId;
  const jobs = threadId ? deps.jobs : undefined;
  const opened = record ? undefined : deps.commands?.(request.botId).open(command, () => !stopped());
  if (opened && "refusal" in opened) return { status: 409, error: opened.refusal };
  const ticket = opened?.ticket;
  let assignedBox: RunBox | undefined;
  const job = (run: RunRecord): ComputerJob => ({
    durable: assignedBox?.durableJobs ?? run.durable ?? false,
    computerId: run.computerId,
    id: run.id, botId: run.botId, threadId: threadId!, command: run.command, startedAt: run.startedAt,
  });
  const releases: Array<() => void> = [];
  if (record && jobs) releases.push(jobs.hold(record.id));
  const calledAt = (deps.now ?? Date.now)();
  let startedId: string | undefined;
  let missedStop = false;
  const recordJob = (run: RunRecord) => {
    startedId = run.id;
    if (!jobs) return;
    missedStop = jobs.stoppedSince(threadId!, calledAt);
    releases.push(jobs.hold(run.id));
    const errandId = request.errand?.();
    jobs.started(errandId ? { ...job(run), errandId } : job(run));
  };
  try {
    let outcome = record ? completedRemoteRun(record) : null;
    if (!outcome) {
      const repository = record || managedFolder ? null : (deps.repositoryOf ?? repositoryOf)(folder);
      const now = deps.now ?? Date.now;
      const started = now();
      const computer = await deps.computer(request.botId, { ...(repository ? { repository } : {}), ...(request.active ? { wanted: request.active } : {}), budgetMs: asked, ...(record?.managedFolder && record.computerId ? { expectedId: record.computerId } : {}) });
      assignedBox = computer.box;
      if (stopped()) return { status: 409, error: endedText(record?.id) };
      if (record && computerForJob({ state: "running", ...computer }, record).state === "unsure") return { status: 502, error: `${COMPUTER_UNCHECKED_TEXT} ${checkFirst(record.id)}` };
      const left = () => stopped() || wrote() ? 0 : started + windowMs - now();
      outcome = record
        ? await deps.runs.finish(computer.box, record, undefined, left)
        : await deps.runs.run(computer.box, { botId: request.botId, folder, subdir, command: deps.attachments && threadId ? await deps.attachments(computer.box, request.botId, threadId, command) : command, left, ...(handed.vault ? { vault: handed.vault } : {}), ...(managedFolder ? { managedFolder } : {}), started: recordJob, ...(ticket ? { launching: () => ticket.send() } : {}), ...(outputs === "remote" ? { outputs } : {}), ...(request.active ? { active: request.active } : {}) });
      ticket?.saw({ exitCode: 0 });
      if (outcome.state === "finished" && !stopped()) {
        const processes = await deps.runs.leftBehind(computer.box, { id: outcome.id, computerId: record?.computerId ?? computer.box.computerId }).catch(() => []);
        if (processes.length) {
          noteLeftRunning({ via: "run", computer: computer.box.computerId ?? "", command: record?.command ?? command, processes, runId: outcome.id }, { botId: request.botId, threadId });
          outcome = { ...outcome, note: [outcome.note, runLeftRunningNote(processes)].filter(Boolean).join(" ") };
        }
      }
    }
    if (jobs) {
      const stillGoing = outcome.state === "running" && outcome.exitCode === null;
      if (!stillGoing) jobs.ended(outcome.id, runEnd(outcome, (deps.now ?? Date.now)()));
      else if (record && !stopped() && !outcome.unconfirmed) jobs.started(job(record));
    }
    if (stopped()) return { status: 409, error: stoppedWaitText(outcome) };
    const text = outcome.state === "running" && wrote() ? `${outcome.unconfirmed ? PERSON_WROTE_UNCONFIRMED_TEXT : PERSON_WROTE_TEXT}\n${outcomeText(outcome)}` : outcomeText(outcome);
    return { status: 200, text: maskValues(text, handed.secrets), failed: outcome.state === "failed" };
  } catch (error) {
    if ((error as { code?: unknown })?.code !== START_UNCONFIRMED) {
      if (startedId) ticket?.saw({ exitCode: 0 });
      else ticket?.notSent();
    }
    if ((error as { code?: unknown })?.code === "still_starting") return { status: 200, text: record ? `Your cloud computer is still starting, so the command could not be checked yet. ${checkFirst(record.id)}` : STILL_STARTING_TEXT };
    if ((error as { code?: unknown })?.code === "window_ended") {
      noteDiagnostic("run.out-of-time-before-start", { botId: request.botId, ...(threadId ? { threadId } : {}), note: "the call's time ran out before the command started", fields: { waitMs: windowMs, folder: managedFolder ? "assigned" : "sent", wrote: wrote() } });
      return { status: 200, text: wrote() ? WROTE_BEFORE_START_TEXT : WINDOW_ENDED_TEXT };
    }
    const why = maskValues(error instanceof Error ? error.message : String(error), handed.secrets);
    if ((error as { code?: unknown })?.code === START_UNCONFIRMED) return { status: 502, error: why };
    const known = record?.id ?? startedId;
    if ((error as { code?: unknown })?.code === "cancelled" || (request.active && !request.active())) return { status: 409, error: endedText(known) };
    return { status: 502, error: known && !why.includes(known) ? `${why} (run_id ${known}). ${checkFirst(known)}` : why };
  } finally {
    await ticket?.close(!stopped());
    for (const release of releases) release();
    if (missedStop) void deps.stopJob?.(threadId!, startedId!).catch(() => {});
  }
}
