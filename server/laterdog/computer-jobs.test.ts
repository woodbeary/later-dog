import { existsSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { removeTempDir } from "../testing/cleanup.ts";
import { cloudComputerStartBudgetMs } from "./cloud-start.ts";
import { COMMAND_WORDS_MAX, ComputerJobs, JOB_CHECK_MS, UNREADABLE_MS, commandWords, type ComputerJob, type ComputerJobProbe, type JobComputer } from "./computer-jobs.ts";
import { whyNotWoken } from "./job-wake.ts";
import { MAX_RUN_MS, type RunBox } from "./computer-runs.ts";

const dir = mkdtempSync(join(tmpdir(), "computer-jobs-"));
afterAll(() => removeTempDir(dir));
const box = {} as RunBox;
const running: JobComputer = { state: "running", box };
const job = (over: Partial<ComputerJob> = {}): ComputerJob => ({ id: "abcd1234", botId: "dog", threadId: "t1", command: "pnpm test", startedAt: 1_000, ...over });
const probe = (over: Partial<ComputerJobProbe> = {}): ComputerJobProbe => ({ computer: async () => running, exit: async () => null, liveness: async () => "alive", stop: async () => "gone", ...over });

describe("jobs a dog left running on its computer", () => {
  it("reconciles a restored full-allowance job after nine hours, an outage and a home restart, then wakes on its actual exit", async () => {
    const file = join(dir, "legacy-durable.json");
    writeFileSync(file, JSON.stringify([job()]));
    let now = 9 * 3_600_000;
    let jobs = new ComputerJobs(file, { now: () => now });
    const unsure = probe({ computer: async () => ({ state: "unsure" }) });
    await jobs.check(unsure);
    now += UNREADABLE_MS + 1;
    expect(await jobs.check(unsure)).toEqual([]);
    const box = { durableJobs: true, computerId: "first" } as RunBox;
    let stops = 0;
    const reads = probe({ computer: async () => ({ state: "running", box }), stop: async () => { stops++; return "gone"; } });
    expect(await jobs.check({ ...reads, liveness: async () => "unsure" })).toEqual([]);
    expect(jobs.live("t1")[0].computerId).toBeUndefined();
    expect(await jobs.check(reads)).toEqual([]);
    expect(jobs.live("t1")[0]).toMatchObject({ durable: true, computerId: "first" });
    jobs = new ComputerJobs(file, { now: () => now });
    await jobs.check(unsure);
    now += UNREADABLE_MS * 2;
    expect(await jobs.check(unsure)).toEqual([]);
    expect(await jobs.check({ ...reads, exit: async () => ({ exitCode: 0, at: now }) })).toEqual(["abcd1234"]);
    const [done] = jobs.unannounced();
    expect(done.end.how).toBe("finished");
    expect(whyNotWoken(done)).toBeNull();
    expect(stops).toBe(0);
  });

  it("checks current entitlement and the issuing computer before applying a job deadline", async () => {
    const jobs = new ComputerJobs(null, { now: () => MAX_RUN_MS * 5 });
    jobs.started(job({ durable: true, computerId: "original" }));
    let touches = 0;
    const other = probe({ computer: async () => ({ state: "running", box: { durableJobs: true, computerId: "replacement" } as RunBox }),
      exit: async () => { touches++; return null; }, stop: async () => { touches++; return "gone"; } });
    await jobs.check(other);
    expect(await jobs.check(other)).toEqual(["abcd1234"]);
    expect(jobs.unannounced()[0].end.how).toBe("gone");
    expect(touches).toBe(0);
    jobs.started(job({ durable: true, computerId: "original" }));
    await jobs.check(probe({ computer: async () => ({ state: "running", box: { durableJobs: false, computerId: "original" } as RunBox }) }));
    expect(jobs.unannounced()[0]).toMatchObject({ durable: false, end: { how: "overdue" } });
  });

  it("counts a job for its chat until it ends, and tells the chat each time", () => {
    const changed: string[] = [];
    const jobs = new ComputerJobs(null, { changed: (id) => changed.push(id) });
    jobs.started(job());
    expect(jobs.count("t1")).toBe(1);
    expect(jobs.count("t2")).toBe(0);
    jobs.ended("abcd1234");
    expect(jobs.count("t1")).toBe(0);
    expect(changed).toEqual(["t1", "t1"]);
  });

  it("describes a chat's live jobs: how many, since when, and how many are past the longest a run may take", () => {
    let now = 50_000;
    const jobs = new ComputerJobs(null, { now: () => now });
    expect(jobs.facts("t1")).toEqual({});
    jobs.started(job({ id: "aaaa0001", startedAt: 20_000 }));
    jobs.started(job({ id: "aaaa0002", startedAt: 10_000 }));
    jobs.started(job({ id: "aaaa0003", startedAt: 5_000 }));
    jobs.finished("aaaa0003", { how: "finished", exitCode: 0, at: 6_000 });
    expect(jobs.facts("t1")).toEqual({ computerJobs: 2, computerSince: 10_000 });
    now = 15_000 + MAX_RUN_MS;
    expect(jobs.facts("t1")).toEqual({ computerJobs: 2, computerSince: 10_000, computerBackground: 1 });
    expect(jobs.facts("t2")).toEqual({});
  });

  it("shows a job past the longest a run may take as in the background only while its computer cannot be read, until a check stops it", async () => {
    let now = 1_000;
    const jobs = new ComputerJobs(null, { now: () => now });
    jobs.started(job());
    now = 1_000 + MAX_RUN_MS + JOB_CHECK_MS;
    expect(jobs.facts("t1")).toMatchObject({ computerJobs: 1, computerBackground: 1 });
    expect(await jobs.check(probe({ computer: async () => ({ state: "unsure" }) }))).toEqual([]);
    expect(jobs.facts("t1")).toMatchObject({ computerJobs: 1, computerBackground: 1 });
    expect(await jobs.check(probe())).toEqual(["abcd1234"]);
    expect(jobs.facts("t1")).toEqual({});
    expect(jobs.unannounced().map((j) => [j.end.how, j.end.stop])).toEqual([["overdue", "gone"]]);
  });

  it("survives a restart of the home, from its ledger", () => {
    const file = join(dir, "restart.json");
    new ComputerJobs(file).started(job());
    expect(new ComputerJobs(file).live("t1")).toEqual([job()]);
  });

  it("moves an unreadable ledger aside, says so, and starts empty", () => {
    const file = join(dir, "corrupt.json");
    writeFileSync(file, "{not json");
    const said: string[] = [];
    const jobs = new ComputerJobs(file, { log: (line) => said.push(line) });
    expect(jobs.count("t1")).toBe(0);
    expect(existsSync(file)).toBe(false);
    expect(readdirSync(dir).some((name) => name.startsWith("corrupt.json.corrupt-"))).toBe(true);
    expect(said[0]).toContain("unreadable");
  });

  it("ends a job on its exit record at once, and on its computer asleep or missing only on two readings in a row", async () => {
    const jobs = new ComputerJobs(null, { now: () => 9_000 });
    jobs.started(job({ id: "aaaa0001" }));
    jobs.started(job({ id: "aaaa0002", botId: "asleep" }));
    jobs.started(job({ id: "aaaa0003" }));
    jobs.started(job({ id: "aaaa0004" }));
    jobs.started(job({ id: "aaaa0005", botId: "gone" }));
    const exits: Record<string, { exitCode: number; at?: number }> = { aaaa0001: { exitCode: 0, at: 5_000 }, aaaa0004: { exitCode: 2 } };
    const look = probe({
      computer: async (botId) => (botId === "asleep" ? { state: "asleep" } : botId === "gone" ? { state: "gone" } : running),
      exit: async (_box, j) => exits[j.id] ?? null,
    });
    expect((await jobs.check(look)).sort()).toEqual(["aaaa0001", "aaaa0004"]);
    expect((await jobs.check(look)).sort()).toEqual(["aaaa0002", "aaaa0005"]);
    expect(jobs.live("t1").map((j) => j.id)).toEqual(["aaaa0003"]);
    expect(jobs.unannounced().map((j) => [j.id, j.end.how, j.end.exitCode, j.end.at])).toEqual([
      ["aaaa0001", "finished", 0, 5_000], ["aaaa0002", "asleep", undefined, 9_000], ["aaaa0004", "failed", 2, 9_000], ["aaaa0005", "gone", undefined, 9_000],
    ]);
  });

  it("changes nothing at once when the computer is in any other state or cannot be asked, and a failed reading starts the count again", async () => {
    const jobs = new ComputerJobs(null);
    jobs.started(job());
    const gone = probe({ computer: async () => ({ state: "gone" }) });
    expect(await jobs.check(probe({ computer: async () => ({ state: "unsure" }) }))).toEqual([]);
    expect(await jobs.check(probe({ computer: async () => { throw new Error("network"); } }))).toEqual([]);
    expect(await jobs.check(gone)).toEqual([]);
    expect(await jobs.check(probe({ computer: async () => { throw new Error("network"); } }))).toEqual([]);
    expect(await jobs.check(gone)).toEqual([]);
    expect(await jobs.check(probe({ computer: async () => ({ state: "unsure" }) }))).toEqual([]);
    expect(await jobs.check(gone)).toEqual([]);
    expect(await jobs.check(probe({ computer: async () => ({ state: "asleep" }) }))).toEqual([]);
    expect(jobs.count("t1")).toBe(1);
  });

  const unreadable: Array<[string, ComputerJobProbe["computer"]]> = [
    ["in an error state, still starting or switched off", async () => ({ state: "unsure" })],
    ["unreachable", async () => { throw new Error("computers service unreachable"); }],
  ];
  for (const [label, computer] of unreadable) {
    it(`ends a job as lost, to be told once, after its computer has been ${label} for the set time`, async () => {
      let now = 1_000;
      const jobs = new ComputerJobs(null, { now: () => now });
      jobs.started(job());
      const look = probe({ computer });
      for (let waited = 0; waited < UNREADABLE_MS; waited += JOB_CHECK_MS) {
        expect(await jobs.check(look)).toEqual([]);
        now += JOB_CHECK_MS;
      }
      expect(jobs.count("t1")).toBe(1);
      expect(await jobs.check(look)).toEqual(["abcd1234"]);
      expect(jobs.count("t1")).toBe(0);
      expect(jobs.unannounced().map((j) => [j.id, j.end.how, j.end.at])).toEqual([["abcd1234", "lost", now]]);
    });
  }

  it("starts the unreadable time again once the computer can be read", async () => {
    let now = 1_000;
    const jobs = new ComputerJobs(null, { now: () => now });
    jobs.started(job());
    const lost = probe({ computer: async () => ({ state: "unsure" }) });
    expect(await jobs.check(lost)).toEqual([]);
    now += UNREADABLE_MS - 1;
    expect(await jobs.check(probe())).toEqual([]);
    now += 1;
    expect(await jobs.check(lost)).toEqual([]);
    now += UNREADABLE_MS - 1;
    expect(await jobs.check(lost)).toEqual([]);
    expect(jobs.count("t1")).toBe(1);
    now += 1;
    expect(await jobs.check(lost)).toEqual(["abcd1234"]);
  });

  it("waits longer than a cloud computer may take to start before calling it unreadable", () => {
    expect(UNREADABLE_MS).toBeGreaterThan(cloudComputerStartBudgetMs({}));
  });

  it("ends a job whose processes are gone without an exit record quietly, on two readings in a row", async () => {
    const jobs = new ComputerJobs(null, { now: () => 2_000 });
    jobs.started(job());
    const dead = probe({ liveness: async () => "dead" });
    expect(await jobs.check(dead)).toEqual([]);
    expect(await jobs.check(probe({ liveness: async () => "unsure" }))).toEqual([]);
    expect(await jobs.check(dead)).toEqual([]);
    expect(await jobs.check(dead)).toEqual(["abcd1234"]);
    expect(jobs.unannounced().map((j) => j.end.how)).toEqual(["lost"]);
  });

  it("ends a job the computer restarted under as cut off, on two readings in a row, and leaves it for the dog to be told", async () => {
    const file = join(dir, "cut.json");
    const jobs = new ComputerJobs(file, { now: () => 2_000 });
    jobs.started(job({ durable: true }));
    const cut = probe({ liveness: async () => "cut" });
    expect(await jobs.check(cut)).toEqual([]);
    expect(await jobs.check(cut)).toEqual(["abcd1234"]);
    const [done] = new ComputerJobs(file).unannounced();
    expect(done.end).toEqual({ how: "lost", restarted: true, at: 2_000 });
    expect(whyNotWoken(done)).toBeNull();
  });

  it("starts the count of a restart again after a reading that says otherwise, and calls a command seen dead just before the restart cut off too", async () => {
    const jobs = new ComputerJobs(null, { now: () => 2_000 });
    jobs.started(job());
    const cut = probe({ liveness: async () => "cut" });
    for (const between of [probe(), probe({ liveness: async () => "unsure" }), probe({ computer: async () => ({ state: "unsure" }) })]) {
      expect(await jobs.check(cut)).toEqual([]);
      expect(await jobs.check(between)).toEqual([]);
    }
    expect(await jobs.check(probe({ liveness: async () => "dead" }))).toEqual([]);
    expect(await jobs.check(cut)).toEqual([]);
    expect(await jobs.check(cut)).toEqual(["abcd1234"]);
    const [done] = jobs.unannounced();
    expect(done.end).toEqual({ how: "lost", restarted: true, at: 2_000 });
    expect(whyNotWoken(done)).toBeNull();
  });

  it("never stops or calls overdue a job past the longest a run may take once the computer has restarted under it", async () => {
    let now = 1_000;
    const jobs = new ComputerJobs(null, { now: () => now });
    jobs.started(job());
    let stops = 0;
    const cut = probe({ liveness: async () => "cut", stop: async () => { stops += 1; return "gone"; } });
    now = 1_000 + MAX_RUN_MS;
    expect(await jobs.check(cut)).toEqual([]);
    expect(await jobs.check(cut)).toEqual(["abcd1234"]);
    expect(stops).toBe(0);
    expect(jobs.unannounced().map((j) => [j.end.how, j.end.restarted])).toEqual([["lost", true]]);
  });

  it("stops a job once it has run for the longest a run may take, and ends it as stopped after that time", async () => {
    let now = 1_000;
    const jobs = new ComputerJobs(null, { now: () => now });
    jobs.started(job());
    const stopped: string[] = [];
    const look = probe({ stop: async (_box, j) => { stopped.push(j.id); return "gone"; } });
    now = 1_000 + MAX_RUN_MS;
    expect(await jobs.check(look)).toEqual(["abcd1234"]);
    expect(stopped).toEqual(["abcd1234"]);
    expect(jobs.count("t1")).toBe(0);
    expect(jobs.unannounced().map((j) => [j.id, j.end.how, j.end.stop, j.end.at])).toEqual([["abcd1234", "overdue", "gone", now]]);
  });

  it("leaves a job running, without stopping it, just under the longest a run may take", async () => {
    let now = 1_000;
    const jobs = new ComputerJobs(null, { now: () => now });
    jobs.started(job());
    const stopped: string[] = [];
    now = 1_000 + MAX_RUN_MS - 1;
    expect(await jobs.check(probe({ stop: async (_box, j) => { stopped.push(j.id); return "gone"; } }))).toEqual([]);
    expect(stopped).toEqual([]);
    expect(jobs.count("t1")).toBe(1);
    expect(jobs.unannounced()).toEqual([]);
  });

  it("ends a job that finished by then on its exit code, without stopping anything", async () => {
    let now = 1_000;
    const jobs = new ComputerJobs(null, { now: () => now });
    jobs.started(job());
    const stopped: string[] = [];
    now = 1_000 + MAX_RUN_MS + 60_000;
    expect(await jobs.check(probe({ exit: async () => ({ exitCode: 0 }), stop: async (_box, j) => { stopped.push(j.id); return "gone"; } }))).toEqual(["abcd1234"]);
    expect(stopped).toEqual([]);
    expect(jobs.unannounced().map((j) => [j.end.how, j.end.exitCode])).toEqual([["finished", 0]]);
  });

  it("ends a job whose command died without a result as ended without a result, not stopped, even once it is past the longest a run may take", async () => {
    let now = 1_000;
    const jobs = new ComputerJobs(null, { now: () => now });
    jobs.started(job());
    const stopped: string[] = [];
    const dead = probe({ liveness: async () => "dead", stop: async (_box, j) => { stopped.push(j.id); return "gone"; } });
    now = 1_000 + MAX_RUN_MS;
    expect(await jobs.check(dead)).toEqual([]);
    now += JOB_CHECK_MS;
    expect(await jobs.check(dead)).toEqual(["abcd1234"]);
    expect(stopped).toEqual([]);
    expect(jobs.unannounced().map((j) => [j.end.how, j.end.stop])).toEqual([["lost", undefined]]);
  });

  it("still stops a job past that time when its computer cannot say whether the command is alive", async () => {
    let now = 1_000;
    const jobs = new ComputerJobs(null, { now: () => now });
    jobs.started(job());
    now = 1_000 + MAX_RUN_MS;
    expect(await jobs.check(probe({ liveness: async () => { throw new Error("exec timed out"); } }))).toEqual(["abcd1234"]);
    expect(jobs.unannounced().map((j) => [j.end.how, j.end.stop])).toEqual([["overdue", "gone"]]);
  });

  it("ends a job past that time even when stopping it fails, keeps what the stop answered, and asks its computer nothing more about it", async () => {
    let now = 1_000;
    const jobs = new ComputerJobs(null, { now: () => now });
    jobs.started(job({ id: "aaaa0001" }));
    jobs.started(job({ id: "aaaa0002" }));
    jobs.started(job({ id: "aaaa0003" }));
    const asked: string[] = [];
    const look = probe({
      exit: async (_box, j) => { asked.push(`exit ${j.id}`); return null; },
      liveness: async (_box, j) => { asked.push(`liveness ${j.id}`); return "alive"; },
      stop: async (_box, j) => { asked.push(`stop ${j.id}`); if (j.id === "aaaa0001") throw new Error("exec timed out"); return j.id === "aaaa0003" ? "partial" : "alive"; },
    });
    now = 1_000 + MAX_RUN_MS;
    expect((await jobs.check(look)).sort()).toEqual(["aaaa0001", "aaaa0002", "aaaa0003"]);
    expect(jobs.unannounced().map((j) => [j.id, j.end.how, j.end.stop])).toEqual([["aaaa0001", "overdue", "alive"], ["aaaa0002", "overdue", "alive"], ["aaaa0003", "overdue", "partial"]]);
    asked.length = 0;
    now += JOB_CHECK_MS;
    expect(await jobs.check(look)).toEqual([]);
    expect(asked).toEqual([]);
  });

  it("forgets a job the dog read itself; the person's Stop keeps a job shown until its end is confirmed and never announces it", async () => {
    const jobs = new ComputerJobs(null);
    jobs.started(job({ id: "aaaa0001" }));
    jobs.finished("aaaa0001", { how: "finished", exitCode: 0, at: 5 });
    jobs.ended("aaaa0001");
    expect(jobs.unannounced()).toEqual([]);
    jobs.started(job({ id: "aaaa0002" }));
    jobs.started(job({ id: "aaaa0003" }));
    jobs.finished("aaaa0003", { how: "failed", exitCode: 1, at: 5 });
    expect(jobs.quiet("t1").map((j) => j.id)).toEqual(["aaaa0002"]);
    expect(jobs.unannounced()).toEqual([]);
    expect(jobs.count("t1")).toBe(1);
    await jobs.check(probe({ exit: async () => ({ exitCode: 143 }) }));
    expect(jobs.count("t1")).toBe(0);
    expect(jobs.unannounced()).toEqual([]);
  });

  it("still reads a ledger written when a sleeping or missing computer was recorded as stopped", () => {
    const file = join(dir, "older.json");
    writeFileSync(file, JSON.stringify([{ ...job(), end: { how: "stopped", at: 5 } }]));
    expect(new ComputerJobs(file).unannounced().map((j) => j.end.how)).toEqual(["stopped"]);
  });

  it("remembers an ending it has not told the dog about across a restart, and forgets it once told", () => {
    const file = join(dir, "told.json");
    const before = new ComputerJobs(file);
    before.started(job());
    before.finished("abcd1234", { how: "finished", exitCode: 0, at: 5 });
    const after = new ComputerJobs(file);
    expect(after.unannounced().map((j) => j.id)).toEqual(["abcd1234"]);
    after.announced(["abcd1234"]);
    expect(new ComputerJobs(file).unannounced()).toEqual([]);
  });

  it("leaves a job alone while a call is already waiting on it", async () => {
    const jobs = new ComputerJobs(null, { now: () => 2_000 });
    jobs.started(job());
    const release = jobs.hold("abcd1234");
    expect(await jobs.check(probe({ exit: async () => ({ exitCode: 0 }) }))).toEqual([]);
    release();
    expect(await jobs.check(probe({ exit: async () => ({ exitCode: 0 }) }))).toEqual(["abcd1234"]);
  });

  it("lists the commands a chat left running past their call, by their own words, oldest first, and never the one a call still waits on", () => {
    const jobs = new ComputerJobs(null, { now: () => 5_000 });
    jobs.started(job({ id: "later", command: "cd /work/app && pnpm dev --port 3000", startedAt: 3_000 }));
    jobs.started(job({ id: "first", command: "python3 serve.py\necho done", startedAt: 2_000 }));
    jobs.started(job({ id: "held", command: "pnpm test", startedAt: 4_000 }));
    jobs.started(job({ id: "elsewhere", threadId: "t2", command: "make", startedAt: 1_000 }));
    jobs.hold("held");
    expect(jobs.leftRunning("t1")).toEqual([
      { id: "first", words: "python3 serve.py", startedAt: 2_000 },
      { id: "later", words: "pnpm dev --port 3000", startedAt: 3_000 },
    ]);
    jobs.finished("later", { how: "finished", exitCode: 0, at: 5_000 });
    expect(jobs.leftRunning("t1").map((left) => left.id)).toEqual(["first"]);
  });

  it("tells the chat the moment a command outlives the call that started it, and not while another hold remains", () => {
    const told: string[] = [];
    const jobs = new ComputerJobs(null, { changed: (threadId) => told.push(threadId) });
    jobs.started(job({ id: "run" }));
    told.length = 0;
    const one = jobs.hold("run");
    const two = jobs.hold("run");
    one();
    expect(told).toEqual([]);
    expect(jobs.leftRunning("t1")).toEqual([]);
    two();
    two();
    expect(told).toEqual(["t1"]);
    expect(jobs.leftRunning("t1").map((left) => left.id)).toEqual(["run"]);
    const ended = jobs.hold("run");
    jobs.ended("run");
    told.length = 0;
    ended();
    expect(told).toEqual([]);
  });

  it("words a command by its first real line, without the folder change or exported settings before it, secrets hidden and clipped", () => {
    expect(commandWords("cd '/work/my app' && export NODE_ENV=production; npm run build")).toBe("npm run build");
    expect(commandWords("export A=1 && export B=2 && ./start.sh")).toBe("./start.sh");
    expect(commandWords("\n\n  node server.js  \nmore")).toBe("node server.js");
    expect(commandWords("cd /work")).toBe("cd /work");
    expect(commandWords("NODE_ENV=production PORT=3000 pnpm build")).toBe("pnpm build");
    expect(commandWords(`GREETING="hello there" MODE='very quiet' ./start.sh`)).toBe("./start.sh");
    expect(commandWords("cd /work && STAMP=$(date +%s) node run.js")).toBe("node run.js");
    expect(commandWords("OUT=/tmp/a; LEVEL=2 && make all")).toBe("make all");
    expect(commandWords("API_HOST=example.test\npnpm test")).toBe("pnpm test");
    expect(commandWords("FLAGS=--quiet")).toBe("FLAGS=--quiet");
    expect(commandWords("node check.js --mode=fast")).toBe("node check.js --mode=fast");
    expect(commandWords("curl -H 'Authorization: Bearer sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789' https://x.test")).not.toContain("abcdefghijklmnopqrstuvwxyz0123456789");
    const long = commandWords(`node ${"a".repeat(200)}`);
    expect(long.length).toBe(COMMAND_WORDS_MAX);
    expect(long.endsWith("…")).toBe(true);
  });

  it("marks a command as left in the background only once it is past the longest a run may take", () => {
    let now = 1_000 + MAX_RUN_MS;
    const jobs = new ComputerJobs(null, { now: () => now });
    jobs.started(job({ id: "server01", command: "python3 -m http.server 8787", startedAt: 1_000 }));
    jobs.started(job({ id: "build001", command: "pnpm build", startedAt: now }));
    expect(jobs.leftRunning("t1")).toEqual([
      { id: "server01", words: "python3 -m http.server 8787", startedAt: 1_000 },
      { id: "build001", words: "pnpm build", startedAt: now },
    ]);
    now += 1;
    expect(jobs.leftRunning("t1").map((command) => command.background)).toEqual([true, undefined]);
  });

  it("counts as work a restart cuts only a job that does not outlive the home's server", () => {
    const jobs = new ComputerJobs(null, { now: () => 5_000 });
    expect(jobs.hasWorkARestartCuts()).toBe(false);
    jobs.started(job({ id: "server01", command: "python3 -m http.server 8787", durable: true }));
    expect(jobs.hasActiveWork()).toBe(true);
    expect(jobs.hasWorkARestartCuts()).toBe(false);
    jobs.started(job({ id: "shared01", durable: false }));
    expect(jobs.hasWorkARestartCuts()).toBe(true);
    jobs.finished("shared01", { how: "finished", exitCode: 0, at: 6_000 });
    expect(jobs.hasWorkARestartCuts()).toBe(false);
    jobs.started(job({ id: "legacy01" }));
    expect(jobs.hasWorkARestartCuts()).toBe(true);
  });
});
