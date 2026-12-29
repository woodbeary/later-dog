import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ComputerJobs, runEnd, type ComputerJob } from "./computer-jobs.ts";
import { bindDiagnostics, flushDiagnostics, readDiagnostics } from "./diagnostics-journal.ts";
import { folderBusyFields, forgetHeldLongNotes, noteFolderBusy } from "./folder-busy-diagnostics.ts";
import { busyMessage } from "./folder-lock-holder.ts";
import { commandProgram } from "./job-diagnostics.ts";
import type { RunBox } from "./computer-runs.ts";

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "laterdog-folder-journal-"));
  bindDiagnostics(dir);
  forgetHeldLongNotes();
});
afterEach(() => {
  bindDiagnostics(null);
  rmSync(dir, { recursive: true, force: true });
});

async function entries(kind: string) {
  await flushDiagnostics(dir);
  return (await readDiagnostics(dir, { since: 0, limit: 100, kind })).reverse();
}

const now = Date.parse("2026-12-06T23:30:00.000Z");
const startedAt = Date.parse("2026-12-06T21:02:00.000Z");
const holder = { pid: 1234, program: "node", action: "locked", startedAt };
const folder = "/home/dog/work/interpreter";

describe("folder entries in the diagnostics journal", () => {
  it("notes folder.busy with the holder's program, pid, action, start and minutes held", async () => {
    expect(noteFolderBusy(new Error(busyMessage(folder, holder, now)), { botId: "interpreter", threadId: "t1" }, now)).toBe(true);
    const [busy] = await entries("folder.busy");
    expect(busy).toEqual({
      at: expect.any(String),
      source: "home",
      kind: "folder.busy",
      botId: "interpreter",
      threadId: "t1",
      note: "a waiter gave up on the working folder's checkout lock",
      fields: { path: folder, holderKnown: true, holderProgram: "node", holderPid: 1234, holderAction: "locked", holderSince: "2026-12-06T21:02:00.000Z", heldMinutes: 148 },
    });
  });

  it("notes folder.held-long once per holder after ten minutes, however often waiters give up", async () => {
    const message = busyMessage(folder, holder, now);
    noteFolderBusy(message, {}, now);
    noteFolderBusy(message, {}, now + 60_000);
    const long = await entries("folder.held-long");
    expect(long).toHaveLength(1);
    expect(long[0]).toMatchObject({ kind: "folder.held-long", fields: { path: folder, holderPid: 1234, heldMinutes: 148 } });
    expect(await entries("folder.busy")).toHaveLength(2);
  });

  it("does not note folder.held-long for a holder under ten minutes", async () => {
    noteFolderBusy(busyMessage(folder, holder, startedAt + 9 * 60_000), {}, startedAt + 9 * 60_000);
    expect(await entries("folder.held-long")).toEqual([]);
    expect(await entries("folder.busy")).toHaveLength(1);
  });

  it("notes a busy folder with no live holder as unknown, and ignores errors that are not about a busy folder", async () => {
    expect(noteFolderBusy(new Error(`folder tool stopped with exit 2\n${busyMessage(folder, null)}`))).toBe(true);
    expect(noteFolderBusy(new Error("Working folder checkout did not complete"))).toBe(false);
    expect(noteFolderBusy(undefined)).toBe(false);
    const all = await entries("folder.");
    expect(all.map((entry) => [entry.kind, entry.fields])).toEqual([["folder.busy", { path: folder, holderKnown: false }]]);
  });

  it("reads the folder path from the busy message an older folder tool still sends", () => {
    expect(folderBusyFields(`Another checkout still holds this working folder: ${folder}`)).toEqual({ path: folder, holderKnown: false });
  });
});

describe("computer job entries in the diagnostics journal", () => {
  const job: ComputerJob = { id: "abcd1234", botId: "interpreter", threadId: "t1", command: "cd app && PORT=3000 nohup node server.js --secret-flag x", startedAt, computerId: "cmp_1" };

  it("notes job.started and job.finished with the id, the program, the exit code and the run time", async () => {
    let clock = startedAt;
    const jobs = new ComputerJobs(null, { now: () => clock });
    jobs.started(job);
    clock = startedAt + 5_000;
    await jobs.check({ computer: async () => ({ state: "running", box: { computerId: "cmp_1", durableJobs: true } as RunBox }), exit: async () => ({ exitCode: 3, at: clock }), liveness: async () => "exited", stop: async () => "gone" });
    const [started] = await entries("job.started");
    expect(started).toEqual({ at: expect.any(String), source: "home", kind: "job.started", botId: "interpreter", threadId: "t1", fields: { id: "abcd1234", program: "node", computerId: "cmp_1" } });
    const [finished] = await entries("job.finished");
    expect(finished).toEqual({ at: expect.any(String), source: "home", kind: "job.finished", botId: "interpreter", threadId: "t1", fields: { id: "abcd1234", program: "node", how: "failed", exitCode: 3, ms: 5_000 } });
  });

  it("notes job.finished when a call sees its own job end and when Stop ends one, so every started job has an end", async () => {
    const jobs = new ComputerJobs(null);
    jobs.started(job);
    jobs.ended("abcd1234", runEnd({ state: "finished", exitCode: 0 }, startedAt + 2_500));
    jobs.started({ ...job, id: "abcd1235", command: "pnpm test" });
    jobs.ended("abcd1235", runEnd({ state: "failed", exitCode: null }, startedAt + 4_000));
    jobs.started({ ...job, id: "abcd1236", command: "python3 crawl.py" });
    jobs.ended("abcd1236", { how: "stopped", stop: "partial", at: startedAt + 9_000 });
    jobs.started({ ...job, id: "abcd1237", command: "ls" });
    jobs.ended("abcd1237");
    expect((await entries("job.started")).map((entry) => entry.fields?.id)).toEqual(["abcd1234", "abcd1235", "abcd1236", "abcd1237"]);
    expect((await entries("job.finished")).map((entry) => entry.fields)).toEqual([
      { id: "abcd1234", program: "node", how: "finished", exitCode: 0, ms: 2_500 },
      { id: "abcd1235", program: "pnpm", how: "failed", exitCode: null, ms: 4_000 },
      { id: "abcd1236", program: "python3", how: "stopped", exitCode: null, ms: 9_000, stop: "partial" },
    ]);
  });

  it("notes that a job ended because its computer restarted under it", async () => {
    const jobs = new ComputerJobs(null);
    jobs.started(job);
    jobs.finished("abcd1234", { how: "lost", restarted: true, at: startedAt + 7_000 });
    expect((await entries("job.finished")).map((entry) => entry.fields)).toEqual([{ id: "abcd1234", program: "node", how: "lost", exitCode: null, ms: 7_000, restarted: true }]);
  });

  it("notes a job's start once, even when a call waits on it again while it still runs", async () => {
    const jobs = new ComputerJobs(null);
    jobs.started(job);
    jobs.started(job);
    jobs.ended("abcd1234", runEnd({ state: "finished", exitCode: 0 }, startedAt + 2_000));
    expect((await entries("job.started")).map((entry) => entry.fields?.id)).toEqual(["abcd1234"]);
    expect((await entries("job.finished")).map((entry) => entry.fields?.id)).toEqual(["abcd1234"]);
  });

  it("notes a job's end once, even when the ledger saw it finish before the call ended it", async () => {
    const jobs = new ComputerJobs(null);
    jobs.started(job);
    jobs.finished("abcd1234", { how: "finished", exitCode: 0, at: startedAt + 1_000 });
    jobs.ended("abcd1234", runEnd({ state: "finished", exitCode: 0 }, startedAt + 2_000));
    expect(await entries("job.finished")).toHaveLength(1);
  });

  it("names a job by its program and never by its arguments", () => {
    expect(commandProgram("pnpm test")).toBe("pnpm");
    expect(commandProgram("cd /w && FOO=1 timeout 30 /usr/bin/python3 -m http.server 8000")).toBe("python3");
    expect(commandProgram("(sudo -n ./run.sh 'with words')")).toBe("run.sh");
    expect(commandProgram("cd /w")).toBe("unknown");
  });
});
