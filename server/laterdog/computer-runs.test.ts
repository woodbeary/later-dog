import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmdirSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { removeTempDir } from "../testing/cleanup.ts";
import { type ComputerJob, ComputerJobs, JOB_CHECK_MS } from "./computer-jobs.ts";
import { outcomeText } from "./computer-run-route.ts";
import { bringBackList, bringBackRoom, changesSince, ComputerRuns, computerRunPollMs, LEAST_POLL_MS, MAX_BRING_BACK_BYTES, parts, POLL_MS, refusedBeforeRunning, ROOM_FOR_EVERYTHING, type RunBox, type RunRecord, runKey, setupKey, stampFolder } from "./computer-runs.ts";
import { IMAGE_BYTES, spaceFrom } from "./disk-budget.ts";

const ENVIRONMENTS_MODULE = "../../deploy/laterdog/computers/src/environments.ts";
const environments = await import(ENVIRONMENTS_MODULE);
const roots: string[] = [];

afterAll(async () => {
  for (const root of roots.splice(0)) await removeTempDir(root);
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

function localBox(home: string) {
  mkdirSync(join(home, ".local/bin"), { recursive: true });
  writeFileSync(join(home, ".local/bin/pnpm"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(home, ".local/bin/pnpm"), 0o755);
  const commands: string[] = [];
  const box: RunBox = {
    async exec(command) {
      commands.push(command);
      const out = spawnSync("bash", ["-c", command], { cwd: home, env: { ...process.env, HOME: home }, encoding: "utf8" });
      return { exitCode: out.status, stdout: out.stdout, stderr: out.stderr };
    },
    async write(path, bytes) {
      mkdirSync(dirname(join(home, path)), { recursive: true });
      writeFileSync(join(home, path), bytes);
    },
    async read(path) { return readFileSync(join(home, path)); },
  };
  return { box, commands };
}

function project() {
  const root = tempDir("computer-runs-");
  const folder = join(root, "site");
  mkdirSync(join(folder, "src"), { recursive: true });
  mkdirSync(join(folder, "node_modules/react"), { recursive: true });
  writeFileSync(join(folder, "package.json"), "{}");
  writeFileSync(join(folder, "src/page.ts"), "export const page = 1;\n");
  writeFileSync(join(folder, "node_modules/react/index.js"), "x".repeat(1000));
  const old = new Date(Date.now() - 60_000);
  for (const path of ["package.json", "src/page.ts"]) utimesSync(join(folder, path), old, old);
  return { root, folder, computer: join(root, "computer"), state: join(root, "state") };
}

const fast = { sleep: async () => undefined };

describe("a heavy command on the dog's own computer", () => {
  it("keeps scratch files on the computer and reads the receipt after the home restarts without waking the computer", async () => {
    const { folder, computer, state } = project();
    mkdirSync(computer);
    const { box, commands } = localBox(computer);
    const runs = new ComputerRuns(state, fast);
    const result = await runs.run(box, { botId: "dog", folder, outputs: "remote", command: "echo scratch > report.txt; echo done; exit 7" });
    expect(result).toMatchObject({ state: "finished", outputs: "remote", exitCode: 7, broughtBack: [], output: "done\n" });
    expect(existsSync(join(folder, "report.txt"))).toBe(false);
    expect(readFileSync(join(computer, "runs", runKey(folder), "report.txt"), "utf8")).toBe("scratch\n");
    expect(commands.some((command) => command.includes("python3 -c"))).toBe(false);

    const later = new ComputerRuns(state, fast);
    const record = later.record("dog", result.id)!;
    const offline = { exec: async () => { throw new Error("computer unavailable"); }, write: box.write, read: box.read };
    expect(await later.finish(offline, record)).toMatchObject({ id: result.id, state: "finished", outputs: "remote", exitCode: 7, output: "done\n" });
    const another = await later.run(box, { botId: "dog", folder, outputs: "remote", command: "cat report.txt" });
    expect(another).toMatchObject({ state: "finished", sentFiles: 0, output: "scratch\n" });
  });

  it("makes room before a command on a filling computer and says what it removed", async () => {
    const { folder, computer, state } = project();
    const stale = join(computer, "old-copy");
    mkdirSync(join(stale, "node_modules/react"), { recursive: true });
    for (const path of ["package.json", "pnpm-lock.yaml", "node_modules/react/index.js"]) writeFileSync(join(stale, path), "x".repeat(4096));
    const dayAgo = new Date(Date.now() - 24 * 60 * 60_000);
    for (const path of ["package.json", "pnpm-lock.yaml", "node_modules/react/index.js", "node_modules/react", "node_modules", "."]) utimesSync(join(stale, path), dayAgo, dayAgo);
    const { box } = localBox(computer);
    const runs = new ComputerRuns(state, { ...fast, diskLimits: { tidyPercent: 0, warnPercent: 101, idleMinutes: 60, urgentIdleMinutes: 5, fullPercent: 101 } });

    const result = await runs.run(box, { botId: "dog", folder, outputs: "remote", command: 'test -d "$HOME/old-copy/node_modules" && echo still-there || echo gone' });

    expect(result).toMatchObject({ state: "finished", output: "gone\n" });
    expect(result.disk?.removed).toContain("old-copy/node_modules");
    expect(outcomeText(result)).toContain("old-copy/node_modules");
    expect(existsSync(join(stale, "package.json"))).toBe(true);
  });

  const losingTheAnswerTo = (box: RunBox, wanted: (command: string) => boolean, after: (command: string) => Promise<void>): RunBox => ({
    ...box,
    async exec(command, timeoutMs) {
      if (!wanted(command)) return box.exec(command, timeoutMs);
      await after(command);
      throw new Error("the connection was lost");
    },
  });
  const launches = (command: string) => command.endsWith("echo started");

  it("follows a command whose start was never answered instead of leaving it unrecorded", async () => {
    const { folder, computer, state } = project();
    mkdirSync(computer);
    const { box } = localBox(computer);
    const lost = losingTheAnswerTo(box, launches, async (command) => {
      await box.exec(command, 30_000);
      const id = /runs\/\.logs\/([0-9a-f]{8})\.lock/.exec(command)![1];
      await expect.poll(() => existsSync(join(computer, "runs/.logs", `${id}.exit`))).toBe(true);
    });
    const runs = new ComputerRuns(state, fast);
    const started: RunRecord[] = [];
    const result = await runs.run(lost, { botId: "dog", folder, outputs: "remote", command: "echo once >> count.txt", started: (record) => started.push(record) });
    expect(result).toMatchObject({ state: "finished", exitCode: 0 });
    expect(started.map((record) => record.id)).toEqual([result.id]);
    expect(readFileSync(join(computer, "runs", runKey(folder), "count.txt"), "utf8")).toBe("once\n");
  });

  it.each([["no exit code", null], ["a failed exec", -1], ["a timeout", 124], ["a kill", 137]])("keeps the record when the start comes back with %s", async (_what, exitCode) => {
    const { folder, computer, state } = project();
    mkdirSync(computer);
    const { box } = localBox(computer);
    const answering: RunBox = {
      ...box,
      async exec(command, timeoutMs) {
        const answer = await box.exec(command, timeoutMs);
        if (!launches(command)) return answer;
        const id = /runs\/\.logs\/([0-9a-f]{8})\.lock/.exec(command)![1];
        await expect.poll(() => existsSync(join(computer, "runs/.logs", `${id}.exit`))).toBe(true);
        return { exitCode, stdout: "", stderr: "" };
      },
    };
    const runs = new ComputerRuns(state, fast);
    const result = await runs.run(answering, { botId: "dog", folder, outputs: "remote", command: "echo once >> count.txt" });
    expect(result).toMatchObject({ state: "finished", exitCode: 0 });
    expect(readFileSync(join(computer, "runs", runKey(folder), "count.txt"), "utf8")).toBe("once\n");
  });

  it("keeps no record of a command sent to a computer that was not running", async () => {
    const { folder, computer, state } = project();
    mkdirSync(computer);
    const { box } = localBox(computer);
    let id = "";
    const asleep: RunBox = { ...box, exec: async (command, timeoutMs) => {
      if (!launches(command)) return box.exec(command, timeoutMs);
      id = /runs\/\.logs\/([0-9a-f]{8})\.lock/.exec(command)![1];
      return { exitCode: null, stdout: "", stderr: "The computer is not running (it is asleep; wake it first)." };
    } };
    const runs = new ComputerRuns(state, fast);
    const failed = await runs.start(asleep, { botId: "dog", folder, outputs: "remote", command: "echo never" }).then(() => null, (error: Error & { code?: string }) => error);
    expect(failed!.message).toContain("not running");
    expect(failed!.code).not.toBe("start_unconfirmed");
    expect(runs.record("dog", id)).toBeNull();
  });

  it("keeps no record of a command whose start could not connect", async () => {
    const { folder, computer, state } = project();
    mkdirSync(computer);
    const { box } = localBox(computer);
    let id = "";
    const unreachable: RunBox = { ...box, exec: async (command, timeoutMs) => {
      if (!launches(command)) return box.exec(command, timeoutMs);
      id = /runs\/\.logs\/([0-9a-f]{8})\.lock/.exec(command)![1];
      throw new TypeError("fetch failed", { cause: Object.assign(new Error("getaddrinfo"), { code: "EAI_AGAIN" }) });
    } };
    const runs = new ComputerRuns(state, fast);
    const failed = await runs.start(unreachable, { botId: "dog", folder, outputs: "remote", command: "echo never" }).then(() => null, (error: Error & { code?: string }) => error);
    expect(failed!.message).toContain("could not be reached");
    expect(failed!.code).not.toBe("start_unconfirmed");
    expect(runs.record("dog", id)).toBeNull();
  });

  it("says a command is about to leave before it sends it", async () => {
    const { folder, computer, state } = project();
    mkdirSync(computer);
    const { box } = localBox(computer);
    const order: string[] = [];
    const watched: RunBox = { ...box, exec: (command, timeoutMs) => { if (launches(command)) order.push("sent"); return box.exec(command, timeoutMs); } };
    await new ComputerRuns(state, fast).start(watched, { botId: "dog", folder, outputs: "remote", command: "echo hi", launching: async () => { order.push("about to send"); } });
    expect(order).toEqual(["about to send", "sent"]);
  });

  it("follows a command it cannot confirm, and only later says it did not finish", async () => {
    const { folder, computer, state } = project();
    mkdirSync(computer);
    const { box } = localBox(computer);
    let clock = Date.now();
    const runs = new ComputerRuns(state, { ...fast, now: () => clock });
    const started: RunRecord[] = [];
    const failed = await runs.start(losingTheAnswerTo(box, launches, async () => undefined), { botId: "dog", folder, outputs: "remote", command: "echo never", started: (record) => started.push(record) })
      .then(() => null, (error: Error & { code?: string }) => error);
    expect(failed!.code).toBe("start_unconfirmed");
    const id = /run_id ([0-9a-f]{8})/.exec(failed!.message)![1];
    expect(started.map((record) => record.id)).toEqual([id]);
    const record = runs.record("dog", id)!;
    expect(record).toMatchObject({ command: "echo never", unconfirmed: true });
    const early = await runs.finish(box, record, undefined, () => 0);
    expect(early).toMatchObject({ id, state: "running", unconfirmed: true });
    expect(early.note).toContain("Nothing shows yet that it started");
    clock += 4 * 60_000;
    expect(await runs.finish(box, record)).toMatchObject({ id, state: "failed", exitCode: null });
  });

  it("gives the computer's reason when a start is answered with an error it cannot rule out", async () => {
    const { folder, computer, state } = project();
    mkdirSync(computer);
    const { box } = localBox(computer);
    const failing: RunBox = { ...box, exec: async (command, timeoutMs) => launches(command) ? { exitCode: null, stdout: "", stderr: "The container stopped answering." } : box.exec(command, timeoutMs) };
    const runs = new ComputerRuns(state, fast);
    await expect(runs.start(failing, { botId: "dog", folder, command: "echo maybe" })).rejects.toThrow(/failed: The container stopped answering\., so it may or may not be running \(run_id [0-9a-f]{8}\)/);
  });

  it("keeps the reason and no record when the service refused before running anything", async () => {
    const { folder, computer, state } = project();
    mkdirSync(computer);
    const { box } = localBox(computer);
    const refusing: RunBox = { ...box, exec: async (command, timeoutMs) => launches(command) ? { exitCode: null, stdout: "", stderr: "This dog is moving to another computer.", refused: true } : box.exec(command, timeoutMs) };
    const runs = new ComputerRuns(state, fast);
    const started: RunRecord[] = [];
    await expect(runs.start(refusing, { botId: "dog", folder, command: "echo no", started: (record) => started.push(record) })).rejects.toThrow("This dog is moving");
    expect(started).toEqual([]);
    expect(readdirSync(join(state, "dog")).filter((name) => name.startsWith("run-"))).toEqual([]);
  });

  it("treats only refusals made before anything runs as certain", () => {
    expect([[503, "box_starting"], [409, "dog_moving"], [409, "dog_moved"], [401, undefined], [413, "too_large"]].map(([status, code]) => refusedBeforeRunning(status as number, code as string | undefined))).toEqual([true, true, true, true, true]);
    expect([[409, "asleep"], [502, "container_error"], [500, undefined], [504, undefined], [502, "invalid_response"]].map(([status, code]) => refusedBeforeRunning(status as number, code as string | undefined))).toEqual([false, false, false, false, false]);
  });

  it("keeps no record of a command the computer refused to start", async () => {
    const { folder, computer, state } = project();
    mkdirSync(computer);
    const { box } = localBox(computer);
    const refusing: RunBox = { ...box, exec: async (command, timeoutMs) => launches(command) ? { exitCode: 1, stdout: "", stderr: "no room" } : box.exec(command, timeoutMs) };
    const runs = new ComputerRuns(state, fast);
    const started: RunRecord[] = [];
    await expect(runs.start(refusing, { botId: "dog", folder, command: "echo no", started: (record) => started.push(record) })).rejects.toThrow("no room");
    expect(started).toEqual([]);
    expect(readdirSync(join(state, "dog")).filter((name) => name.startsWith("run-"))).toEqual([]);
  });

  it("gives back the same run id if recording its result fails, so the caller can retry without another command", async () => {
    const { folder, computer, state } = project();
    mkdirSync(computer);
    const { box, commands } = localBox(computer);
    const runs = new ComputerRuns(state, fast);
    const started = await runs.start(box, { botId: "dog", folder, outputs: "remote", command: "echo ran" });
    const recordPath = join(state, "dog", `run-${started.id}.json`);
    renameSync(recordPath, `${recordPath}.saved`);
    mkdirSync(recordPath);
    try {
      await expect(runs.finish(box, started)).rejects.toThrow(`run_id ${started.id}`);
    } finally {
      rmdirSync(recordPath);
      renameSync(`${recordPath}.saved`, recordPath);
    }
    expect(await runs.finish(box, runs.record("dog", started.id)!)).toMatchObject({ id: started.id, state: "finished", output: "ran\n" });
    expect(commands.filter((command) => command.includes("nohup"))).toHaveLength(1);
  });

  it("sends the folder without build output, runs the command there and brings back only what it made", async () => {
    const { folder, computer, state } = project();
    mkdirSync(computer);
    const { box } = localBox(computer);
    const runs = new ComputerRuns(state, fast);
    const outcome = await runs.run(box, { botId: "dog", folder, command: "mkdir -p dist report && echo built > dist/app.js && echo 'all 12 tests passed' | tee report/result.txt && echo changed > src/page.ts" });
    expect(outcome.state).toBe("finished");
    expect(outcome.exitCode).toBe(0);
    expect(outcome.output).toContain("all 12 tests passed");
    expect(outcome.sentFiles).toBe(2);
    expect(outcome.broughtBack.sort()).toEqual(["report/result.txt", "src/page.ts"]);
    expect(readFileSync(join(folder, "src/page.ts"), "utf8")).toBe("changed\n");
    expect(readFileSync(join(folder, "report/result.txt"), "utf8")).toBe("all 12 tests passed\n");
    expect(existsSync(join(folder, "dist"))).toBe(false);
  });

  it("sends only what changed the next time, removes deleted files there, and reports a failing command", async () => {
    const { folder, computer, state } = project();
    mkdirSync(computer);
    const { box } = localBox(computer);
    const runs = new ComputerRuns(state, fast);
    await runs.run(box, { botId: "dog", folder, command: "true" });
    writeFileSync(join(folder, "src/new.ts"), "export {};\n");
    spawnSync("rm", [join(folder, "package.json")]);
    const outcome = await runs.run(box, { botId: "dog", folder, subdir: "src", command: "ls; ls .. ; exit 3" });
    expect(outcome.sentFiles).toBe(1);
    expect(outcome.exitCode).toBe(3);
    expect(outcome.output).toContain("new.ts");
    expect(outcome.output).not.toContain("package.json");
  });

  it("runs a command that ends in a heredoc or a comment as a terminal would, and hands back its own syntax error with its exit code", async () => {
    const { folder, computer, state } = project();
    mkdirSync(computer);
    const { box } = localBox(computer);
    const runs = new ComputerRuns(state, fast);
    const heredoc = await runs.run(box, { botId: "dog", folder, command: "cd src && cat - <<'EOF'\nread from a heredoc in $(pwd | sed 's,.*/,,')\nEOF" });
    expect(heredoc).toMatchObject({ state: "finished", exitCode: 0 });
    expect(heredoc.output).toBe("read from a heredoc in $(pwd | sed 's,.*/,,')\n");
    const comment = await runs.run(box, { botId: "dog", folder, command: "echo kept # a closing comment" });
    expect(comment).toMatchObject({ state: "finished", exitCode: 0, output: "kept\n" });
    const broken = await runs.run(box, { botId: "dog", folder, command: "if true; then echo never" });
    expect(broken.state).toBe("finished");
    expect(broken.exitCode).toBeGreaterThan(0);
    expect(broken.output).toMatch(/syntax error/);
  });

  it("stops another run's program by its command line, and both runs end with their own exit codes", async () => {
    const { folder, computer, state } = project();
    mkdirSync(computer);
    const { box } = localBox(computer);
    const runs = new ComputerRuns(state, fast);
    const server = await runs.start(box, { botId: "dog", folder, command: "mkdir -p served && cd served && sleep 32.6" });
    for (let tries = 0; tries < 50 && spawnSync("pgrep", ["-f", "^sleep 32[.]6$"]).status !== 0; tries += 1) spawnSync("sleep", ["0.1"]);
    try {
      const stop = await runs.run(box, { botId: "dog", folder, command: 'pkill -f "sleep 32.6"; echo stopped' });
      expect(stop).toMatchObject({ state: "finished", exitCode: 0, output: "stopped\n" });
      const served = await runs.finish(box, runs.record("dog", server.id)!, undefined, runs.window(60_000));
      expect(served).toMatchObject({ state: "finished", exitCode: 143 });
    } finally {
      spawnSync("pkill", ["-f", "^sleep 32[.]6$"]);
    }
  });

  it("runs in a subfolder that is still empty on the home and brings back what it made there", async () => {
    const { folder, computer, state } = project();
    mkdirSync(computer);
    mkdirSync(join(folder, "pub"));
    const { box } = localBox(computer);
    const runs = new ComputerRuns(state, fast);
    const outcome = await runs.run(box, { botId: "dog", folder, subdir: "pub", command: "pwd; echo made > made.txt" });
    expect(outcome.state).toBe("finished");
    expect(outcome.exitCode).toBe(0);
    expect(outcome.output).toMatch(/\/pub\n/);
    expect(outcome.broughtBack).toEqual(["pub/made.txt"]);
    expect(readFileSync(join(folder, "pub/made.txt"), "utf8")).toBe("made\n");
  });

  it("starts a new session's copy of a project from the packages an earlier copy installed", async () => {
    const { root, folder, computer, state } = project();
    mkdirSync(computer);
    writeFileSync(join(folder, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    const copy = join(root, "next-session", "site");
    mkdirSync(dirname(copy), { recursive: true });
    spawnSync("cp", ["-R", folder, copy]);
    const other = join(root, "other", "site");
    mkdirSync(dirname(other), { recursive: true });
    spawnSync("cp", ["-R", folder, other]);
    writeFileSync(join(other, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\nchanged: true\n");
    const { box } = localBox(computer);
    const runs = new ComputerRuns(state, fast);
    const install = "test -d node_modules/left-pad || (mkdir -p node_modules/left-pad && echo installed > node_modules/left-pad/index.js && echo INSTALLED)";

    const first = await runs.run(box, { botId: "dog", folder, command: install });
    expect(first.output).toContain("INSTALLED");
    expect(first.note ?? "").not.toContain("Reused");

    const failed = await runs.run(box, { botId: "dog", folder: other, command: "mkdir -p node_modules/broken; exit 1" });
    expect(failed.exitCode).toBe(1);

    const second = await runs.run(box, { botId: "dog", folder: copy, command: install });
    expect(second.exitCode).toBe(0);
    expect(second.output).not.toContain("INSTALLED");
    expect(second.note).toContain("Reused the packages");
    expect(existsSync(join(copy, "node_modules/left-pad"))).toBe(false);

    const unmatched = await runs.run(box, { botId: "dog", folder: other, command: install });
    expect(unmatched.output).toContain("INSTALLED");
    expect(unmatched.note ?? "").not.toContain("Reused");
  });

  it("does not copy installed packages into a new folder while the disk is filling", async () => {
    const { root, folder, computer, state } = project();
    mkdirSync(computer);
    writeFileSync(join(folder, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    const copy = join(root, "copy", "site");
    mkdirSync(dirname(copy), { recursive: true });
    spawnSync("cp", ["-R", folder, copy]);
    const { box } = localBox(computer);
    const runs = new ComputerRuns(state, { ...fast, diskLimits: { tidyPercent: 0, warnPercent: 101, idleMinutes: 60, urgentIdleMinutes: 5, fullPercent: 101 } });
    const install = "test -d node_modules/left-pad || (mkdir -p node_modules/left-pad && echo installed > node_modules/left-pad/index.js && echo INSTALLED)";

    await runs.run(box, { botId: "dog", folder, command: install });
    const second = await runs.run(box, { botId: "dog", folder: copy, command: install });

    expect(second.output).toContain("INSTALLED");
    expect(second.note ?? "").not.toContain("Reused");
    expect(outcomeText(second)).toContain("not copied");
  });

  it("keeps the home's copy of a file someone changed here while the command ran", async () => {
    const { folder, computer, state } = project();
    mkdirSync(computer);
    const { box } = localBox(computer);
    const runs = new ComputerRuns(state, fast);
    const started = await runs.start(box, { botId: "dog", folder, command: "sleep 1; echo theirs > src/page.ts" });
    writeFileSync(join(folder, "src/page.ts"), "mine\n");
    const outcome = await runs.finish(box, started);
    expect(outcome.broughtBack).toEqual([]);
    expect(outcome.note).toContain("src/page.ts");
    expect(readFileSync(join(folder, "src/page.ts"), "utf8")).toBe("mine\n");
  });

  it("brings back an output whose time equals the run's start marker, never an untouched older file, build output or a file changed here", async () => {
    const { folder, computer, state } = project();
    mkdirSync(computer);
    const { box } = localBox(computer);
    const runs = new ComputerRuns(state, fast);
    const started = await runs.start(box, { botId: "dog", folder, command: "mkdir -p dist && echo built > dist/app.js && echo result-7f3a > report.txt && echo theirs > src/page.ts" });
    while (!existsSync(join(computer, "runs/.logs", `${started.id}.exit`))) await new Promise((done) => setTimeout(done, 20));
    const remote = join(computer, "runs", started.key);
    const marker = join(computer, "runs/.logs", `${started.id}.start`);
    expect(spawnSync("touch", ["-r", marker, "report.txt", "src/page.ts", "dist/app.js"], { cwd: remote }).status).toBe(0);
    expect(statSync(join(remote, "report.txt"), { bigint: true }).mtimeNs).toBe(statSync(marker, { bigint: true }).mtimeNs);
    writeFileSync(join(folder, "src/page.ts"), "mine\n");
    const outcome = await runs.finish(box, started);
    expect(outcome.state).toBe("finished");
    expect(outcome.broughtBack).toEqual(["report.txt"]);
    expect(readFileSync(join(folder, "report.txt"), "utf8")).toBe("result-7f3a\n");
    expect(outcome.note).toContain("src/page.ts");
    expect(readFileSync(join(folder, "src/page.ts"), "utf8")).toBe("mine\n");
    expect(existsSync(join(folder, "dist"))).toBe(false);
    expect(readFileSync(join(folder, "package.json"), "utf8")).toBe("{}");
  });

  it("hands back a run id while the command is still going, and finishes it on the next call", async () => {
    const { folder, computer, state } = project();
    mkdirSync(computer);
    const { box } = localBox(computer);
    let clock = 0;
    const runs = new ComputerRuns(state, { now: () => clock, sleep: async () => { clock += 10 * 60_000; } });
    const started = await runs.start(box, { botId: "dog", folder, command: "sleep 2; echo done > out.txt" });
    const first = await runs.finish(box, started);
    expect(first.state).toBe("running");
    expect(first.note).toContain(started.id);
    expect(first.note).toBe(`Still running. Call run_on_computer again with run_id "${started.id}" to keep waiting. That call waits up to its wait_minutes (default 4).`);
    const record = runs.record("dog", started.id)!;
    await new Promise((done) => setTimeout(done, 2500));
    const second = await runs.finish(box, record);
    expect(second.state).toBe("finished");
    expect(readFileSync(join(folder, "out.txt"), "utf8")).toBe("done\n");
  });

  it("serves a server started in the foreground after the call returns, with its first output and run id, until it is stopped", async () => {
    const { folder, computer, state } = project();
    mkdirSync(computer);
    const { box } = localBox(computer);
    const runs = new ComputerRuns(state, { sleep: (ms) => new Promise((done) => setTimeout(done, Math.min(ms, 200))) });
    writeFileSync(join(folder, "index.html"), "the quiz\n");
    writeFileSync(join(folder, "serve.py"), "import http.server, socketserver\nserver = socketserver.TCPServer(('127.0.0.1', 0), http.server.SimpleHTTPRequestHandler)\nprint('serving on', server.server_address[1], flush=True)\nserver.serve_forever()\n");
    const serve = "python3 serve.py";
    const outcome = await runs.run(box, { botId: "dog", folder, command: serve, outputs: "remote", left: runs.window(3_000) });
    try {
      expect(outcome, JSON.stringify(outcome)).toMatchObject({ state: "running" });
      expect(outcome.exitCode).toBeNull();
      expect(outcome.note).toContain(`run_id "${outcome.id}"`);
      const port = Number(/serving on (\d+)/.exec(outcome.output)?.[1]);
      expect(port).toBeGreaterThan(0);
      expect(await (await fetch(`http://127.0.0.1:${port}/index.html`)).text()).toBe("the quiz\n");
      expect(await runs.liveness(box, runs.record("dog", outcome.id)!)).toBe("alive");
      expect(await (await fetch(`http://127.0.0.1:${port}/index.html`)).text()).toBe("the quiz\n");
    } finally {
      expect(await runs.stop(box, runs.record("dog", outcome.id)!)).toBe("gone");
    }
  });

  it.runIf(existsSync("/proc/self/environ"))("names what a finished run left running and nothing from another run", async () => {
    const { folder, computer, state } = project();
    mkdirSync(computer);
    const { box } = localBox(computer);
    const runs = new ComputerRuns(state, fast);
    const left = await runs.run(box, { botId: "dog", folder, command: "setsid nohup sleep 131 > /dev/null 2>&1 < /dev/null & echo started", outputs: "remote" });
    const clean = await runs.run(box, { botId: "dog", folder, command: "echo clean", outputs: "remote" });
    try {
      expect(left.state).toBe("finished");
      expect((await runs.leftBehind(box, runs.record("dog", left.id)!)).map((entry) => entry.command)).toEqual(["sleep 131"]);
      expect(await runs.leftBehind(box, runs.record("dog", clean.id)!)).toEqual([]);
    } finally {
      spawnSync("pkill", ["-f", "^sleep 131$"]);
    }
  });

  it("never looks for what a run left on a computer that did not run it", async () => {
    const commands: string[] = [];
    const box = { computerId: "cmp_new", exec: async (command: string) => { commands.push(command); return { exitCode: 0, stdout: "", stderr: "" }; } } as unknown as RunBox;
    const runs = new ComputerRuns(tempDir("computer-runs-"), fast);
    expect(await runs.leftBehind(box, { id: "abcd1234", computerId: "cmp_old" })).toEqual([]);
    expect(await runs.leftBehind(box, { id: "not-a-run" })).toEqual([]);
    expect(commands).toEqual([]);
  });

  it("never finds its own shell when it asks the computer whether a run is still going", async () => {
    const { folder, computer, state } = project();
    mkdirSync(computer);
    const { box, commands } = localBox(computer);
    const runs = new ComputerRuns(state, fast);
    const started = await runs.start(box, { botId: "dog", folder, command: "sleep 5" });
    const outcome = await runs.finish(box, runs.record("dog", started.id)!, undefined, runs.window(1));
    spawnSync("pkill", ["-f", `runs/[.]logs/${started.id}[.]log`]);
    expect(outcome.state).toBe("running");
    for (const command of commands.filter((command) => /pgrep -f /.test(command))) expect(searchesItself(command, "pgrep"), command).toBe(false);
    const afterStart = commands.slice(commands.findIndex((command) => command.includes("nohup")) + 1);
    expect(afterStart.length).toBeGreaterThan(0);
    for (const command of afterStart) expect(command, command).not.toContain(`runs/.logs/${started.id}.log`);
  });

  it("reads a run whose liveness says dead as not gone once its exit record has appeared", async () => {
    const { state } = project();
    const runs = new ComputerRuns(state, fast);
    const record = { id: "abcd1234" } as RunRecord;
    let exit = "";
    const box = { exec: async (command: string) => ({ exitCode: 0, stdout: command.includes(".pgid") ? "marked\n" : `${exit}<<<\nlog`, stderr: "" }), write: async () => undefined, read: async () => Buffer.alloc(0) } as RunBox;
    runs.liveness = async () => "dead";
    expect(await runs.gone(box, record)).toBe(true);
    exit = "0\n";
    expect(await runs.gone(box, record)).toBe(false);
  });

  it("returns an aged full-allowance run to its caller without killing it or running it again", async () => {
    const { state } = project();
    const runs = new ComputerRuns(state, { now: () => 9 * 3_600_000 });
    const record = { id: "abcd1234", botId: "dog", startedAt: 0, marked: true, computerId: "original" } as RunRecord;
    const commands: string[] = [];
    const box: RunBox = { ...localBox(state).box, durableJobs: true, computerId: "original", exec: async (cmd: string) => {
      commands.push(cmd);
      return { exitCode: 0, stdout: cmd.includes(".pgid") ? "alive\n\u001b[3J" : "<<<\nlog", stderr: "" };
    } };
    expect(await runs.finish(box, record, undefined, () => 0)).toMatchObject({ state: "running", exitCode: null });
    expect(await runs.liveness(box, record)).toBe("alive");
    expect(commands.length).toBeGreaterThan(0);
    expect(commands.some(command => command.includes("kill -TERM") || command.includes("nohup"))).toBe(false);
    const before = commands.length;
    expect(await runs.finish({ ...box, computerId: "new" }, record)).toMatchObject({ state: "failed" });
    expect(commands).toHaveLength(before);
  });

  it("never reads a run started before this home updated as gone while it still runs", async () => {
    const { folder, computer, state } = project();
    mkdirSync(join(computer, "runs/.logs"), { recursive: true });
    const id = "00d0c0de";
    spawnSync("bash", ["-c", `setsid nohup bash -lc 'sleep 31.7' > runs/.logs/${id}.log 2>&1 < /dev/null &`], { cwd: computer });
    const { box } = localBox(computer);
    const runs = new ComputerRuns(state, fast);
    const record: RunRecord = { id, botId: "dog", key: runKey(folder), folder, subdir: "", command: "sleep 31.7", startedAt: Date.now(), sent: {} };
    try {
      expect(await runs.liveness(box, record)).toBe("unsure");
      expect(await runs.gone(box, record)).toBe(false);
      const outcome = await runs.finish(box, record, undefined, runs.window(1));
      expect(outcome.state).toBe("running");
      expect(outcome.exitCode).toBeNull();
    } finally {
      spawnSync("pkill", ["-f", "sleep 31[.]7"]);
    }
  });

  it("never ends a run started before this home updated in the 30-second job check, so the chat gets no notice", async () => {
    const { computer, state } = project();
    mkdirSync(join(computer, "runs/.logs"), { recursive: true });
    const id = "00d0c0df";
    spawnSync("bash", ["-c", `setsid nohup bash -lc 'sleep 31.8' > runs/.logs/${id}.log 2>&1 < /dev/null &`], { cwd: computer });
    const { box } = localBox(computer);
    const runs = new ComputerRuns(state, fast);
    let clock = 1_000_000;
    const changed: string[] = [];
    const jobs = new ComputerJobs(null, { now: () => clock, changed: (threadId) => changed.push(threadId) });
    jobs.started({ id, botId: "dog", threadId: "t1", command: "sleep 31.8", startedAt: clock });
    const probe = { computer: async () => ({ state: "running" as const, box }), exit: (b: RunBox, job: ComputerJob) => runs.ended(b, job), liveness: (b: RunBox, job: ComputerJob) => runs.liveness(b, job), stop: (b: RunBox, job: ComputerJob) => runs.stop(b, job) };
    try {
      changed.length = 0;
      expect(await jobs.check(probe)).toEqual([]);
      clock += JOB_CHECK_MS;
      expect(await jobs.check(probe)).toEqual([]);
      expect(changed).toEqual([]);
    } finally {
      spawnSync("pkill", ["-f", "sleep 31[.]8"]);
    }
  });

  it.each(["finish", "stop"])("can %s the same detached command after a home restart before it records its process group", async (action) => {
    const { folder, computer, state } = project();
    mkdirSync(computer);
    const { box } = localBox(computer);
    writeFileSync(join(computer, "wait-for-release"), 'for i in $(seq 1 200); do [ ! -f "$HOME/release" ] || exec "$@"; sleep 0.1; done; exit 1');
    const delayed = { ...box, exec: (command: string, timeout: number) => box.exec(command.replaceAll("nohup bash -lc", "nohup sh ./wait-for-release bash -lc"), timeout) };
    const started = await new ComputerRuns(state, fast).start(delayed, { botId: "dog", folder, outputs: "remote", command: "echo finished" });
    const resumed = new ComputerRuns(state, fast);
    const record = resumed.record("dog", started.id)!;
    try {
      expect(existsSync(join(computer, "runs/.logs", `${record.id}.pgid`))).toBe(false);
      expect(await resumed.liveness(box, record)).toBe("alive");
      expect(await resumed.finish(box, record, undefined, () => 0)).toMatchObject({ id: started.id, state: "running" });
      if (action === "stop") expect(await resumed.stop(box, record)).toBe("gone");
    } finally { writeFileSync(join(computer, "release"), ""); }
    if (action === "stop") expect(await resumed.liveness(box, record)).toBe("dead");
    else expect(await resumed.finish(box, record)).toMatchObject({ id: started.id, state: "finished", output: "finished\n" });
  });

  it("reads a run this home started as lost when its wrapper died before it wrote its group id", async () => {
    const { folder, computer, state } = project();
    mkdirSync(computer);
    const { box } = localBox(computer);
    const runs = new ComputerRuns(state, fast);
    const record = await runs.start(box, { botId: "dog", folder, command: "sleep 31.9" });
    for (let tries = 0; tries < 50 && !(existsSync(join(computer, `runs/.logs/${record.id}.pgid`)) && readFileSync(join(computer, `runs/.logs/${record.id}.pgid`), "utf8").trim()); tries += 1) spawnSync("sleep", ["0.1"]);
    const pg = readFileSync(join(computer, "runs/.logs", `${record.id}.pgid`), "utf8").trim();
    spawnSync("kill", ["-KILL", `-${pg}`]);
    spawnSync("rm", ["-f", join(computer, "runs/.logs", `${record.id}.pgid`)]);
    spawnSync("pkill", ["-f", "sleep 31[.]9"]);
    let clock = 1_000_000;
    const jobs = new ComputerJobs(null, { now: () => clock });
    jobs.started({ id: record.id, botId: "dog", threadId: "t1", command: record.command, startedAt: clock });
    const probe = { computer: async () => ({ state: "running" as const, box }), exit: (b: RunBox, job: ComputerJob) => runs.ended(b, job), liveness: (b: RunBox, job: ComputerJob) => runs.liveness(b, job), stop: (b: RunBox, job: ComputerJob) => runs.stop(b, job) };
    expect(await runs.liveness(box, record)).toBe("dead");
    expect(await runs.gone(box, record)).toBe(true);
    expect(await jobs.check(probe)).toEqual([]);
    clock += JOB_CHECK_MS;
    expect(await jobs.check(probe)).toEqual([record.id]);
  });

  const rewrite = (state: string, record: RunRecord, change: Partial<RunRecord>) => writeFileSync(join(state, "dog", `run-${record.id}.json`), JSON.stringify({ ...record, ...change }));
  const ANOTHER_BOOT = "00000000-1111-4222-8333-444444444444";

  async function killedRun(command: string) {
    const { folder, computer, state } = project();
    mkdirSync(computer);
    const { box } = localBox(computer);
    const runs = new ComputerRuns(state, fast);
    const started = await runs.start(box, { botId: "dog", folder, command });
    const groupFile = join(computer, "runs/.logs", `${started.id}.pgid`);
    await expect.poll(() => existsSync(groupFile) && readFileSync(groupFile, "utf8").trim() !== "" && existsSync(join(computer, "runs/.logs", `${started.id}.start`))).toBe(true);
    const record = runs.record("dog", started.id)!;
    spawnSync("bash", ["-c", `kill -KILL -- -${readFileSync(groupFile, "utf8").trim()}`]);
    await expect.poll(() => runs.liveness(box, record)).toBe("dead");
    return { box, runs, state, computer, record, groupFile };
  }

  it("keeps the boot a command started on, and reads it from another boot as cut off unless it left an exit record", async () => {
    const { box, runs, state, computer, record } = await killedRun("sleep 37.1");
    expect(record.boot).toMatch(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i);
    expect(await runs.gone(box, record)).toBe(true);
    expect((await runs.finish(box, record)).note).toBe("It stopped before finishing and left no exit code. Run it again if you still need its result.");

    rewrite(state, record, { boot: ANOTHER_BOOT });
    expect(await runs.liveness(box, record)).toBe("cut");
    expect(await runs.gone(box, record)).toBe(true);
    expect(await runs.finish(box, record)).toMatchObject({ id: record.id, state: "failed", exitCode: null, note: "Your cloud computer restarted while this was running, so it may not have finished. Check what it left, and what it may already have sent or changed, before running it again." });

    rewrite(state, record, { boot: undefined });
    expect(await runs.liveness(box, record)).toBe("dead");

    rewrite(state, record, { boot: ANOTHER_BOOT });
    writeFileSync(join(computer, "runs/.logs", `${record.id}.exit`), "0\n");
    expect(await runs.liveness(box, record)).toBe("exited");
  }, 30_000);

  it("never signals the process that took a cut-off run's group id", async () => {
    const { box, runs, state, record, groupFile } = await killedRun("sleep 37.2");
    const other = spawn("sleep", ["37.3"], { detached: true, stdio: "ignore" });
    try {
      writeFileSync(groupFile, String(other.pid));
      expect(await runs.liveness(box, record)).toBe("alive");
      rewrite(state, record, { boot: ANOTHER_BOOT });
      expect(await runs.liveness(box, record)).toBe("cut");
      expect(await runs.stop(box, record)).toBe("gone");
      await new Promise((done) => setTimeout(done, 300));
      expect([other.exitCode, other.signalCode]).toEqual([null, null]);
    } finally {
      other.kill("SIGKILL");
    }
  }, 30_000);

  it("never reads a run as gone when its liveness is unsure, alive or cannot be read", async () => {
    const { state } = project();
    const runs = new ComputerRuns(state, fast);
    const record = { id: "abcd1234" } as RunRecord;
    const box = { exec: async () => ({ exitCode: 0, stdout: "<<<\nlog", stderr: "" }), write: async () => undefined, read: async () => Buffer.alloc(0) } as RunBox;
    for (const said of ["unsure", "alive", "exited"] as const) {
      runs.liveness = async () => said;
      expect(await runs.gone(box, record), said).toBe(false);
    }
    runs.liveness = async () => { throw new Error("the computer did not answer"); };
    expect(await runs.gone(box, record)).toBe(false);
  });

  it("asks whether a run is still going only while it has no exit code", async () => {
    const { folder, computer, state } = project();
    mkdirSync(computer);
    const { box, commands } = localBox(computer);
    const runs = new ComputerRuns(state, fast);
    const started = await runs.start(box, { botId: "dog", folder, command: "true" });
    for (let tries = 0; tries < 50 && !existsSync(join(computer, `runs/.logs/${started.id}.exit`)); tries += 1) spawnSync("sleep", ["0.1"]);
    const outcome = await runs.finish(box, runs.record("dog", started.id)!, undefined, runs.window(60_000));
    expect(outcome.state).toBe("finished");
    expect(commands.filter((command) => /pgrep/.test(command))).toEqual([]);
  });

  it("stops a run that passed 2 hours without its kill finding the shell that sends it", async () => {
    const { folder, computer, state } = project();
    mkdirSync(computer);
    const { box, commands } = localBox(computer);
    const clock = { at: 1_000_000 };
    const runs = new ComputerRuns(state, { now: () => clock.at, sleep: async () => undefined });
    const started = await runs.start(box, { botId: "dog", folder, command: "sleep 30" });
    clock.at += 3 * 60 * 60_000;
    const outcome = await runs.finish(box, runs.record("dog", started.id)!, undefined, () => 1);
    expect(outcome.note).toBe("Stopped after 2 hours.");
    for (const kill of commands.filter((command) => /pkill -f /.test(command))) expect(searchesItself(kill, "pkill"), kill).toBe(false);
    for (let tries = 0; tries < 50 && spawnSync("pgrep", ["-f", `runs/[.]logs/${started.id}[.]log`]).status === 0; tries += 1) spawnSync("sleep", ["0.1"]);
    expect(spawnSync("pgrep", ["-f", `runs/[.]logs/${started.id}[.]log`]).status).not.toBe(0);
  });

  it("says a run is over when its command is gone without finishing, instead of waiting up to 2 hours", async () => {
    const { folder, computer, state } = project();
    mkdirSync(computer);
    const { box } = localBox(computer);
    const runs = new ComputerRuns(state, fast);
    const started = await runs.start(box, { botId: "dog", folder, command: "sleep 5" });
    const pattern = `runs/[.]logs/${started.id}[.]log`;
    for (let tries = 0; tries < 50 && !existsSync(join(computer, `runs/.logs/${started.id}.pgid`)); tries += 1) spawnSync("sleep", ["0.1"]);
    spawnSync("pkill", ["-f", pattern]);
    for (let tries = 0; tries < 50 && spawnSync("pgrep", ["-f", pattern]).status === 0; tries += 1) spawnSync("sleep", ["0.1"]);
    const outcome = await runs.finish(box, runs.record("dog", started.id)!, undefined, runs.window(60_000));
    expect(outcome.state).toBe("failed");
    expect(outcome.note).toBe("It stopped before finishing and left no exit code. Run it again if you still need its result.");
  });
});

function searchesItself(command: string, tool: "pgrep" | "pkill"): boolean {
  return [...command.matchAll(new RegExp(`${tool} -f '([^']+)'`, "g"))].some((match) => new RegExp(match[1]!).test(command));
}

function computerShell(home: string, repoDir: string, runKey: string) {
  return (script: string) => {
    const out = spawnSync("bash", ["-c", script], { cwd: home, encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: home, LATERDOG_REPOSITORY: "acme/site", LATERDOG_REPOSITORY_DIR: repoDir, LATERDOG_RUN_KEY: runKey } });
    return { exitCode: out.status, stdout: out.stdout, stderr: out.stderr };
  };
}

const git = (cwd: string, ...args: string[]) => {
  const out = spawnSync("git", ["-c", "user.name=fixture", "-c", "user.email=fixture@example.test", "-c", "init.defaultBranch=main", ...args], { cwd, encoding: "utf8" });
  if (out.status !== 0) throw new Error(out.stderr);
  return out.stdout;
};

describe("a repository environment on the dog's computer", () => {
  it("leaves its packages where run_on_computer reuses them for a session's copy with the same lockfile", async () => {
    const { folder, computer, state } = project();
    mkdirSync(computer);
    writeFileSync(join(folder, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    const repoDir = join(computer, "repos/acme/site");
    mkdirSync(join(repoDir, "node_modules/left-pad"), { recursive: true });
    writeFileSync(join(repoDir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    writeFileSync(join(repoDir, "node_modules/left-pad/index.js"), "from the environment");
    const runKey = await environments.setupRunKey("acme/site");
    const shell = computerShell(computer, repoDir, runKey);
    expect(shell(environments.REGISTER_SCRIPT).exitCode).toBe(0);
    expect(readFileSync(join(computer, "runs/.setup", setupKey(folder)!), "utf8").trim()).toBe(runKey);
    expect(readlinkSync(join(computer, "runs", runKey))).toBe(repoDir);
    expect(shell(`${environments.ENVIRONMENT_PRELUDE}\ncd ${JSON.stringify(repoDir)} && laterdog_lock_key`).stdout.trim()).toBe(setupKey(folder));

    const { box } = localBox(computer);
    const outcome = await new ComputerRuns(state, fast).run(box, { botId: "dog", folder, command: "cat node_modules/left-pad/index.js" });
    expect(outcome.exitCode).toBe(0);
    expect(outcome.output).toContain("from the environment");
    expect(outcome.note).toContain("Reused the packages");
  });

  it("fetches on wake and installs again only when the lockfile changed", async () => {
    const root = tempDir("environment-maintenance-");
    const computer = join(root, "computer");
    const origin = join(root, "origin.git");
    const work = join(root, "work");
    mkdirSync(join(computer, ".local/bin"), { recursive: true });
    writeFileSync(join(computer, ".local/bin/pnpm"), "#!/bin/sh\necho \"$@\" >> \"$HOME/pnpm-calls\"\nmkdir -p node_modules/.installed\n");
    chmodSync(join(computer, ".local/bin/pnpm"), 0o755);
    git(root, "init", "-q", "--bare", origin);
    git(root, "clone", "-q", origin, work);
    writeFileSync(join(work, "package.json"), "{}\n");
    writeFileSync(join(work, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    git(work, "add", ".");
    git(work, "commit", "-q", "-m", "first");
    git(work, "push", "-q", "origin", "HEAD:main");
    const repoDir = join(computer, "repos/acme/site");
    mkdirSync(dirname(repoDir), { recursive: true });
    git(root, "clone", "-q", "--branch", "main", origin, repoDir);
    mkdirSync(join(repoDir, "node_modules"));
    const shell = computerShell(computer, repoDir, await environments.setupRunKey("acme/site"));
    expect(shell(environments.REGISTER_SCRIPT).exitCode).toBe(0);

    const unchanged = shell(environments.MAINTENANCE_SCRIPT);
    expect(environments.maintenanceFrom(unchanged.stdout)).toEqual({ fetched: "yes", installed: "no" });
    expect(existsSync(join(computer, "pnpm-calls"))).toBe(false);

    writeFileSync(join(work, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\npackages: {}\n");
    git(work, "commit", "-q", "-am", "new lockfile");
    git(work, "push", "-q", "origin", "HEAD:main");
    const changed = shell(environments.MAINTENANCE_SCRIPT);
    expect(environments.maintenanceFrom(changed.stdout)).toEqual({ fetched: "yes", installed: "yes" });
    expect(readFileSync(join(repoDir, "pnpm-lock.yaml"), "utf8")).toContain("packages: {}");
    expect(readFileSync(join(computer, "pnpm-calls"), "utf8")).toBe("install --frozen-lockfile --prefer-offline\n");
    expect(existsSync(join(computer, "runs/.setup", setupKey(repoDir)!))).toBe(true);

    expect(environments.maintenanceFrom(shell(environments.MAINTENANCE_SCRIPT).stdout)).toEqual({ fetched: "yes", installed: "no" });
    const missing = computerShell(computer, join(computer, "repos/acme/none"), "0000000000000000");
    expect(environments.maintenanceFrom(missing(environments.MAINTENANCE_SCRIPT).stdout)).toEqual({ fetched: "no_checkout", installed: "no" });
  });
});

describe("the pieces", () => {
  it("compares folder stamps and skips build output", () => {
    const { folder } = project();
    const stamps = stampFolder(folder);
    expect(Object.keys(stamps).sort()).toEqual(["package.json", "src/page.ts"]);
    expect(changesSince({ "a": { size: 1, mtimeMs: 1 }, "b": { size: 1, mtimeMs: 1 } }, { "a": { size: 2, mtimeMs: 1 }, "c": { size: 1, mtimeMs: 1 } })).toEqual({ changed: ["a", "c"], removed: ["b"] });
  });

  it("brings back files up to the size limit and never build output or paths that leave the folder", () => {
    expect(bringBackList("10\t./a.txt\n5\t./node_modules/x.js\n7\t./../escape\n20\t./big.bin\n3\t./c.txt\n", 15)).toEqual({ take: ["a.txt", "c.txt"], skipped: ["big.bin"] });
  });

  it("counts only what a file adds over the copy the home already has", () => {
    const present = (path: string) => (path === "big.bin" ? 18 : 0);
    expect(bringBackList("10\t./a.txt\n20\t./big.bin\n3\t./c.txt\n", 15, present)).toEqual({ take: ["a.txt", "big.bin", "c.txt"], skipped: [] });
    expect(bringBackList("10\t./a.txt\n20\t./big.bin\n", 11, present)).toEqual({ take: ["a.txt"], skipped: ["big.bin"] });
  });

  it("splits large archives into parts the computer accepts", () => {
    expect(parts(Buffer.alloc(25), 10).map((part) => part.length)).toEqual([10, 10, 5]);
    expect(parts(Buffer.alloc(0), 10)).toHaveLength(1);
  });
});


describe("bringing files back to a home short of space", () => {
  const GB = 1024 ** 3;
  const MB = 1024 ** 2;
  const reserve = 1024 * MB;
  const homeWith = (allowance: number) => spaceFrom({ at: 0, disk: { totalBytes: 19.2 * GB, freeBytes: reserve + allowance }, systemBytes: IMAGE_BYTES, ownBytes: 0, saveSliceBytes: 0, saveCopyBytes: 0, pendingRestoreBytes: 0 });

  it("gives the work space left, even at a full home, nothing once that is spent, and says why, whatever the chat already holds", () => {
    const spent = homeWith(0);
    const full = homeWith(100 * MB);
    const tight = homeWith(300 * MB);
    const room = homeWith(8 * GB);
    expect(spent.level).toBe("full");
    expect(full.level).toBe("full");
    expect(tight.level).toBe("tight");
    expect(room.level).toBe("room");
    expect(bringBackRoom(null)).toEqual(ROOM_FOR_EVERYTHING);
    expect(bringBackRoom(spent)).toEqual({ bytes: 0, why: "the home's disk is full" });
    expect(bringBackRoom(full)).toEqual({ bytes: 100 * MB, why: "the home's work space has 100 MB left" });
    expect(bringBackRoom(tight)).toEqual({ bytes: 300 * MB, why: "the home's work space has 300 MB left" });
    expect(bringBackRoom(room)).toEqual({ bytes: MAX_BRING_BACK_BYTES, why: null });
  });

  it("brings back only what fits in the room the home gives the chat and says why the rest stayed", async () => {
    const { folder, computer, state } = project(); mkdirSync(computer);
    const { box } = localBox(computer);
    const asked: string[] = [];
    const runs = new ComputerRuns(state, { ...fast, bringBackRoom: (record: RunRecord) => { asked.push(record.folder); return { bytes: 64 * 1024, why: "the home's work space has 64 KB left" }; } });
    const outcome = await runs.run(box, { botId: "dog", folder, command: "mkdir -p results; head -c 100000 /dev/zero > results/big.bin; echo small > results/small.txt" });
    expect(asked).toEqual([folder]);
    expect(outcome.broughtBack).toEqual(["results/small.txt"]);
    expect(existsSync(join(folder, "results/big.bin"))).toBe(false);
    expect(outcome.note).toMatch(/Left 1 file\(s\) on the computer because the home's work space has 64 KB left: results\/big\.bin\./);
  });

  it("brings back no new file once a full home's work space is spent, and brings files back again once there is room", async () => {
    const { folder, computer, state } = project(); mkdirSync(computer);
    const { box } = localBox(computer);
    let space = homeWith(0);
    const runs = new ComputerRuns(state, { ...fast, bringBackRoom: () => bringBackRoom(space) });
    const stopped = await runs.run(box, { botId: "dog", folder, command: "echo first > first.txt" });
    expect(stopped.broughtBack).toEqual([]);
    expect(existsSync(join(folder, "first.txt"))).toBe(false);
    expect(stopped.note).toMatch(/Left 1 file\(s\) on the computer because the home's disk is full: first\.txt\./);
    space = homeWith(100 * MB);
    expect(space.level).toBe("full");
    const resumed = await runs.run(box, { botId: "dog", folder, command: "echo second > second.txt" });
    expect(resumed.broughtBack).toEqual(["second.txt"]);
    expect(readFileSync(join(folder, "second.txt"), "utf8")).toBe("second\n");
    expect(resumed.note ?? "").not.toMatch(/Left/);
  });

  it("never brings back more than the usual cap however much room the home has", async () => {
    const { folder, computer, state } = project(); mkdirSync(computer);
    const { box } = localBox(computer);
    const runs = new ComputerRuns(state, { ...fast, bringBackRoom: () => ({ bytes: Number.POSITIVE_INFINITY, why: null }) });
    const outcome = await runs.run(box, { botId: "dog", folder, command: "echo small > small.txt" });
    expect(outcome.broughtBack).toEqual(["small.txt"]);
    expect(outcome.note ?? "").not.toMatch(/Left/);
  });
});

describe("generated transfer paths", () => {
  it("leaves all 252 generated files on the computer while returning source and results", async () => {
    const { folder, computer, state } = project(); mkdirSync(computer);
    mkdirSync(join(folder, ".open-next")); writeFileSync(join(folder, ".open-next/keep.js"), "home copy");
    const { box } = localBox(computer);
    const outcome = await new ComputerRuns(state, fast).run(box, { botId: "dog", folder,
      command: "mkdir -p apps/site/.open-next/assets apps/site/.wrangler/tmp/dev apps/site/.wrangler/state apps/site/.wrangler/cache results .git; for i in $(seq 1 252); do echo generated > apps/site/.open-next/assets/$i.js; done; echo scratch > apps/site/.wrangler/tmp/dev/x; echo state > apps/site/.wrangler/state/db; echo cache > apps/site/.wrangler/cache/x; echo source > src/page.ts; echo result > results/check.txt; echo ref > .git/HEAD" });
    expect(outcome.broughtBack.sort()).toEqual([".git/HEAD", "apps/site/.wrangler/cache/x", "apps/site/.wrangler/state/db", "results/check.txt", "src/page.ts"]);
    expect(outcome.sentFiles).toBe(2);
    expect(existsSync(join(folder, "apps/site/.open-next"))).toBe(false);
    expect(readFileSync(join(folder, ".open-next/keep.js"), "utf8")).toBe("home copy");
    expect(readFileSync(join(computer, "runs", runKey(folder), "apps/site/.open-next/assets/252.js"), "utf8")).toBe("generated\n");
  });
  it("filters legacy stamps before removal while still deleting removed real source remotely", async () => {
    const { folder, computer, state } = project(); mkdirSync(computer);
    const key = runKey(folder); const remote = join(computer, "runs", key);
    const oldPaths = [".open-next/assets/old.js", "apps/site/.wrangler/tmp/old.js", "src/deleted.ts"];
    for (const path of oldPaths) { mkdirSync(dirname(join(remote, path)), { recursive: true }); writeFileSync(join(remote, path), "retained"); }
    mkdirSync(join(state, "dog"), { recursive: true });
    writeFileSync(join(state, "dog", `${key}.sent.json`), JSON.stringify(Object.fromEntries(oldPaths.map(path => [path, { size: 8, mtimeMs: 1 }]))));
    const { box } = localBox(computer);
    await new ComputerRuns(state, fast).run(box, { botId: "dog", folder, command: "true" });
    for (const path of oldPaths.slice(0, 2)) expect(readFileSync(join(remote, path), "utf8")).toBe("retained");
    expect(existsSync(join(remote, "src/deleted.ts"))).toBe(false);
    expect(Object.keys(JSON.parse(readFileSync(join(state, "dog", `${key}.sent.json`), "utf8")))).not.toEqual(expect.arrayContaining(oldPaths.slice(0, 2)));
  });
  it("excludes generated paths consistently from stamps, deltas and returned lists", () => {
    const { folder } = project();
    const skip = [".open-next/a", "apps/site/.open-next/a", "apps/site/.wrangler/tmp/dev/a"];
    const keep = ["apps/site/.wrangler/state/db", "apps/site/.wrangler/cache/db", "src/tmp/a", "results/a", ".git/HEAD"];
    for (const path of [...skip, ...keep]) { mkdirSync(dirname(join(folder, path)), { recursive: true }); writeFileSync(join(folder, path), "x"); }
    const stamps = stampFolder(folder);
    for (const path of skip) expect(stamps[path], path).toBeUndefined();
    for (const path of keep) expect(stamps[path], path).toBeTruthy();
    expect(changesSince(Object.fromEntries(skip.map(path => [path, { size: 1, mtimeMs: 1 }])), {})).toEqual({ changed: [], removed: [] });
    expect(bringBackList([...skip, ...keep].map(path => `1\t./${path}`).join("\n")).take).toEqual(keep);
  });
  it("rejects malicious listing and legacy-stamp paths before transfer or removal", () => {
    const paths = ["../outside", "/absolute", "a/../../outside", "a//b", "a/./b", "a\\b", "a\0b", "a\tb"];
    for (const path of paths) {
      expect(bringBackList(`1\t${path}`).take, path).toEqual([]);
      expect(changesSince({ [path]: { size: 1, mtimeMs: 1 } }, {}), path).toEqual({ changed: [], removed: [] });
    }
    for (const size of ["NaN", "-1", "Infinity", "1.5"]) expect(bringBackList(`${size}\tsrc/a`).take).toEqual([]);
    expect(bringBackList("10\tsrc/a\n20\tresults/b\n1\tresults/c", 15)).toEqual({ take: ["src/a", "results/c"], skipped: ["results/b"] });
  });

});

it("answers when the call's time is up while the assigned folder is still arriving, and never starts the command", async () => {
  const { folder, computer, state } = project();
  mkdirSync(computer);
  const local = localBox(computer);
  const box = { ...local.box, computerId: "cmp-fixture", durableJobs: true };
  const scope = { owner: "dog", id: "task-chat", path: folder };
  let arrive = () => {};
  const arriving = new Promise<void>((done) => { arrive = done; });
  const runs = new ComputerRuns(state, { ...fast, windowLookMs: 2, syncFolder: () => arriving });
  let looks = 0;
  const ended = await runs.start(box, { botId: "dog", managedFolder: scope, folder, command: "printf x >> result", left: () => 5 - (looks += 1) }).catch((error: unknown) => error);
  expect(ended).toMatchObject({ code: "window_ended", message: "the call's time ran out before the command started, so nothing was run" });
  expect(looks).toBeGreaterThanOrEqual(5);
  arrive();
  await new Promise((done) => setTimeout(done, 20));
  expect(local.commands.some(command => command.includes("printf x >> result"))).toBe(false);
  expect(existsSync(join(folder, "result"))).toBe(false);
  expect(existsSync(join(state, "dog"))).toBe(false);
});

it("answers a turn that ended while the assigned folder was still arriving as ended, not as out of time", async () => {
  const { folder, computer, state } = project();
  mkdirSync(computer);
  const box = { ...localBox(computer).box, computerId: "cmp-fixture", durableJobs: true };
  const runs = new ComputerRuns(state, { ...fast, windowLookMs: 2, syncFolder: () => new Promise<void>(() => {}) });
  let looks = 0;
  const ended = await runs.start(box, { botId: "dog", managedFolder: { owner: "dog", id: "task-chat", path: folder }, folder, command: "true", left: () => 60_000, active: () => (looks += 1) < 4 }).catch((error: unknown) => error);
  expect(ended).toMatchObject({ code: "cancelled" });
});

it("starts the command as before when the assigned folder arrives inside the call's time", async () => {
  const { folder, computer, state } = project();
  mkdirSync(computer);
  const local = localBox(computer);
  const box = { ...local.box, computerId: "cmp-fixture", durableJobs: true };
  const runs = new ComputerRuns(state, { ...fast, windowLookMs: 2, syncFolder: () => new Promise<void>((done) => setTimeout(done, 15)) });
  const started = await runs.start(box, { botId: "dog", managedFolder: { owner: "dog", id: "task-chat", path: folder }, folder, command: "printf x >> result", left: () => 60_000 });
  expect(started).toMatchObject({ computerId: "cmp-fixture", command: "printf x >> result" });
});

it("runs in the assigned guest folder, records its checkpoint before completion, and retries without executing twice", async () => {
  const { folder, computer, state } = project();
  mkdirSync(computer);
  const local = localBox(computer);
  const box = { ...local.box, computerId: "cmp-fixture", durableJobs: true,
    write: async () => { throw new Error("managed folders must not be packed through home"); },
    read: async () => { throw new Error("managed folders must not be fetched back through home"); } };
  const scope = { owner: "dog", id: "task-chat", path: folder };
  const actions: string[] = [];
  let rejectCheckpoint = true;
  const options = { ...fast, syncFolder: async (_box: RunBox, dog: string, bound: typeof scope, action: "hydrate" | "checkpoint") => {
    expect(dog).toBe("dog");
    expect(bound).toEqual(scope);
    actions.push(action);
    if (action === "checkpoint" && rejectCheckpoint) throw new Error("store offline");
  } };
  const runs = new ComputerRuns(state, options);
  const started = await runs.start(box, { botId: "dog", managedFolder: scope, folder, subdir: "reports/new", command: "printf x >> result" });
  expect(started).toMatchObject({ sentFiles: 0, sentBytes: 0, computerId: "cmp-fixture" });
  await expect(runs.finish(box, started)).rejects.toThrow(started.id);
  expect(runs.record("dog", started.id)?.receipt).toBeUndefined();
  const resumed = new ComputerRuns(state, options);
  rejectCheckpoint = false;
  const done = await resumed.finish(box, resumed.record("dog", started.id)!);
  expect(done).toMatchObject({ state: "finished", exitCode: 0, savedWorkFolder: true, sentFiles: 0, broughtBack: [] });
  expect(readFileSync(join(folder, "reports", "new", "result"), "utf8")).toBe("x");
  expect(actions).toEqual(["hydrate", "checkpoint", "checkpoint"]);
  expect(local.commands.some(command => command.includes("tar -") || command.includes("python3 -c"))).toBe(false);
  expect(await resumed.ended(box, started)).toMatchObject({ exitCode: 0 });
  expect(actions).toHaveLength(3);
});

it("polls a running cloud job every ten seconds by default, with bounded overrides for isolated tests", () => {
  expect(computerRunPollMs({})).toBe(POLL_MS);
  expect(computerRunPollMs({ LATERDOG_COMPUTER_RUN_POLL_MS: "250" })).toBe(250);
  expect(computerRunPollMs({ LATERDOG_COMPUTER_RUN_POLL_MS: "5" })).toBe(LEAST_POLL_MS);
  expect(computerRunPollMs({ LATERDOG_COMPUTER_RUN_POLL_MS: "0" })).toBe(POLL_MS);
  expect(computerRunPollMs({ LATERDOG_COMPUTER_RUN_POLL_MS: "soon" })).toBe(POLL_MS);
});
