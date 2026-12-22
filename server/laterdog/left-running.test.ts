import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { bindDiagnostics, flushDiagnostics } from "./diagnostics-journal.ts";
import { leftRunningNote, leftRunningProbe, newExecMark, noteLeftRunning, processName, processNames, runLeftRunningNote, takeLeftRunning, watchLeftRunning } from "./left-running.ts";
import { readJsonLines } from "../testing/json-lines.ts";

const MARK = "0123456789ab";
const block = (mark: string, lines: string) => `\n@@laterdog-left-running ${mark}@@\n${lines}\n@@laterdog-left-running-end ${mark}@@\n`;
const watched = (command: string, mark = MARK) => spawnSync("bash", ["-c", watchLeftRunning(command, mark)], { encoding: "utf8", timeout: 30_000 });

describe("reading what a command left running", () => {
  it("takes the block at the end of stderr and gives back the command's own stderr untouched", () => {
    const found = takeLeftRunning(`warning: slow\n${block(MARK, "4242\tpython3 arena.py serve --port 8000\n4250\tcloudflared tunnel --url http://localhost:8000")}`, MARK);
    expect(found.stderr).toBe("warning: slow\n");
    expect(found.processes).toEqual([
      { pid: 4242, command: "python3 arena.py serve --port 8000" },
      { pid: 4250, command: "cloudflared tunnel --url http://localhost:8000" },
    ]);
  });

  it("ignores a block with another call's mark, one that is not at the very end, and lines that are not a pid and a command", () => {
    const other = block("ffffffffffff", "4242\tpython3 serve.py");
    expect(takeLeftRunning(other, MARK)).toEqual({ stderr: other, processes: [] });
    const filled = takeLeftRunning(block(MARK, "7\t/bin/bash -c export T=\"$(printf %s 'aHVudGVyMi1odW50ZXIy' | base64 --decode)\"\n8\tbash -c printf %s 'aHVudGVyMi1od"), MARK);
    expect(leftRunningNote(filled.processes)).not.toMatch(/aHVudGVy/);
    const early = `${block(MARK, "4242\tpython3 serve.py")}more output\n`;
    expect(takeLeftRunning(early, MARK)).toEqual({ stderr: early, processes: [] });
    expect(takeLeftRunning(block(MARK, "abc\tpython3\n1\tinit\n77\t\n4242\tnode server.js"), MARK).processes).toEqual([{ pid: 4242, command: "node server.js" }]);
    expect(takeLeftRunning("plain stderr\n", MARK)).toEqual({ stderr: "plain stderr\n", processes: [] });
  });

  it("refuses a mark that could break out of the shell", () => {
    expect(() => watchLeftRunning("true", "x'; rm -rf ~")).toThrow();
    expect(() => leftRunningProbe("BAD NAME", MARK)).toThrow();
  });
});

describe("watching an exec command", () => {
  it("keeps the command's exit code, stdout and stderr", () => {
    const failed = watched("echo out; echo err >&2; exit 7");
    expect(failed.status).toBe(7);
    expect(failed.stdout).toBe("out\n");
    expect(takeLeftRunning(failed.stderr, MARK)).toEqual({ stderr: "err\n", processes: [] });
    expect(watched("printf 'no newline'").stdout).toBe("no newline");
    expect(watched("true").status).toBe(0);
    expect(watched("false").status).toBe(1);
    expect(watched("cd /no/such/folder || exit 1\necho never").status).toBe(1);
  });

  it("runs a command that ends in a comment or a here-document", () => {
    expect(watched("echo hi # trailing comment").stdout).toBe("hi\n");
    const here = watched("cat <<'EOF'\nline one\nEOF");
    expect(here.status).toBe(0);
    expect(here.stdout).toBe("line one\n");
  });

  const linux = existsSync("/proc/self/environ");
  const started: number[] = [];
  afterAll(() => { for (const pid of started) try { process.kill(pid, "SIGKILL"); } catch {} });

  it.runIf(linux)("finds a server a command daemonized itself, and a nohup job, but not what another call started", () => {
    const folder = mkdtempSync(join(tmpdir(), "left-running-"));
    const launcher = join(folder, "arena.py");
    writeFileSync(launcher, [
      "import os, subprocess, sys",
      "if os.fork() == 0:",
      "    os.setsid()",
      "    if os.fork() == 0:",
      "        subprocess.Popen(['sleep', '127'], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)",
      "        quiet = os.open(os.devnull, os.O_RDWR)",
      "        for stream in (0, 1, 2): os.dup2(quiet, stream)",
      "        os.execvp('sleep', ['sleep', '126'])",
      "    os._exit(0)",
      "print('The new quiz is up')",
    ].join("\n"));
    const other = watched("nohup sleep 125 > /dev/null 2>&1 &", "aaaaaaaaaaaa");
    const ran = watched(`python3 ${launcher} up && sleep 0.3\nnohup sleep 128 > /dev/null 2>&1 &\nsleep 0.2\nexit 3`);
    const found = takeLeftRunning(ran.stderr, MARK);
    started.push(...found.processes.map((entry) => entry.pid), ...takeLeftRunning(other.stderr, "aaaaaaaaaaaa").processes.map((entry) => entry.pid));
    expect(ran.status).toBe(3);
    expect(ran.stdout).toBe("The new quiz is up\n");
    expect(found.stderr).toBe("");
    expect(found.processes.map((entry) => entry.command).sort()).toEqual(["sleep 126", "sleep 127", "sleep 128"]);
    expect(found.processes.every((entry) => Number.isSafeInteger(entry.pid) && entry.pid > 1)).toBe(true);
  });

  it.runIf(linux)("says nothing when the command left nothing behind", () => {
    const ran = watched("sleep 0.1 & wait; echo done", newExecMark());
    expect(ran.stdout).toBe("done\n");
    expect(ran.stderr).toBe("");
  });
});

describe("what the dog is told", () => {
  it("names what was left running, says it stops when the computer sleeps, and points to run_on_computer", () => {
    const note = leftRunningNote([{ pid: 4242, command: "python3 arena.py serve" }, { pid: 4250, command: "cloudflared tunnel --url http://localhost:8000" }]);
    expect(note).toContain("python3 arena.py serve (pid 4242); cloudflared tunnel --url http://localhost:8000 (pid 4250)");
    expect(note).toContain("after about 10 minutes with no commands and no one watching its screen (5 on a trial) it goes to sleep, and they stop, along with any link they serve");
    expect(note).toContain("start it with run_on_computer instead, in the foreground");
    expect(note).toContain('outputs "remote" and wait_minutes 1');
    expect(note).toContain("Tell the person how long anything you share stays up.");
    expect(note).not.toMatch(/nohup/);
  });

  it("shortens a long list and a long command line", () => {
    const many = Array.from({ length: 9 }, (_, index) => ({ pid: 100 + index, command: `worker-${index} ${"x".repeat(300)}` }));
    const note = leftRunningNote(many);
    expect(note).toContain("; and 3 more.");
    expect(note).not.toContain("x".repeat(161));
    expect(runLeftRunningNote(many.slice(0, 1))).toMatch(/^The command finished but left this running: worker-0/);
  });

  it("names a process by its program and what it runs", () => {
    expect(processName("/usr/bin/python3 arena.py serve")).toBe("python3 arena.py");
    expect(processName("cloudflared tunnel --url http://localhost:8000")).toBe("cloudflared tunnel");
    expect(processName("bash -c while true; do sleep 1; done")).toBe("bash");
    expect(processNames([{ pid: 2, command: "node a.js" }, { pid: 3, command: "node a.js" }, { pid: 4, command: "sleep 5" }])).toBe("node a.js, sleep 5");
  });
});

describe("the diagnostic", () => {
  it("records the dog, the chat, the computer and the names of what was left running", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "left-running-diag-"));
    bindDiagnostics(dataDir);
    try {
      noteLeftRunning({ via: "exec", computer: "cmp_abc", command: "cd ~/designarena && python3 arena.py up", processes: [{ pid: 4242, command: "python3 arena.py serve" }, { pid: 4250, command: "cloudflared tunnel --url http://localhost:8000" }] }, { botId: "heloc", threadId: "thread-1" });
      noteLeftRunning({ via: "exec", computer: "cmp_abc", command: "true", processes: [] }, { botId: "heloc" });
      await flushDiagnostics(dataDir);
    } finally {
      bindDiagnostics(null);
    }
    const files = readdirSync(join(dataDir, "diagnostics"));
    const entries = files.flatMap((file) => readJsonLines(join(dataDir, "diagnostics", file)));
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      source: "home", kind: "computer.left-running", botId: "heloc", threadId: "thread-1",
      fields: { via: "exec", computer: "cmp_abc", count: 2, names: "python3 arena.py, cloudflared tunnel", command: "cd ~/designarena && python3 arena.py up" },
    });
  });
});
