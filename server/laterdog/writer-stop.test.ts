import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { removeTempDir } from "../testing/cleanup.ts";
import { IMAGE_BYTES, spaceFrom, type HomeSpace } from "./disk-budget.ts";
import {
  chatOfProcess, ioWritten, looksLikeEngine, readWriterProcesses, stopLine, wholeGroup, WRITER_LOOK_MS, WRITER_QUICK_LOOK_MS, WRITER_STOP_GRACE_MS, writerJobs, writerStop,
  type WriterProcess, type WriterStopped,
} from "./writer-stop.ts";

const GB = 1024 ** 3;
const MB = 1024 ** 2;
const SELF = 100;
const UID = 1000;
const ROOTS = ["/data/task-workspaces"];
const TEMP = "/tmp/laterdog-chats";
const scene = { self: SELF, uid: UID, roots: ROOTS, tempRoot: TEMP };
const homeAt = (share: number, taken = 0, saveCopyBytes = 0): HomeSpace => spaceFrom({ at: 0, disk: { totalBytes: 19.2 * GB, freeBytes: share * 19.2 * GB - taken }, systemBytes: IMAGE_BYTES, ownBytes: 0, saveSliceBytes: 0, saveCopyBytes, pendingRestoreBytes: 0 });
const ROOM = homeAt(0.4);
const TIGHT = homeAt(0.12);
const FULL = homeAt(0.03);

function proc(pid: number, ppid: number, argv: string, more: Partial<WriterProcess> = {}): WriterProcess {
  return { pid, ppid, group: 0, started: pid * 10, uid: UID, argv, cwd: "", mark: null, written: 0, ...more };
}

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) removeTempDir(dir); });

describe("reading what a process wrote", () => {
  it("counts written bytes less the ones cancelled by a truncate or delete", () => {
    expect(ioWritten("rchar: 10\nwchar: 99\nwrite_bytes: 4096\ncancelled_write_bytes: 1024\n")).toBe(3072);
    expect(ioWritten("write_bytes: 4096\n")).toBe(4096);
    expect(ioWritten("write_bytes: 10\ncancelled_write_bytes: 50\n")).toBe(0);
    expect(ioWritten("")).toBeNull();
  });

  it("reads pid, parent, group, owner, command, folder, chat mark and writes from /proc, and passes over a process that has already exited", () => {
    const procDir = mkdtempSync(join(tmpdir(), "writer-proc-"));
    dirs.push(procDir);
    const cwd = mkdtempSync(join(tmpdir(), "writer-cwd-"));
    dirs.push(cwd);
    const make = (pid: number, ppid: number, uid: number, argv: string[], environ: string, io: string, state = "S") => {
      const dir = join(procDir, String(pid));
      mkdirSync(dir);
      writeFileSync(join(dir, "stat"), `${pid} (dd (copy)) ${state} ${ppid} ${ppid + 1} 1 0 -1 4194304 0 0 0 0 0 0 0 0 20 0 1 0 ${pid * 7} 0 0`);
      writeFileSync(join(dir, "status"), `Name:\tdd\nUid:\t${uid}\t${uid}\t${uid}\t${uid}\n`);
      writeFileSync(join(dir, "cmdline"), `${argv.join("\0")}\0`);
      writeFileSync(join(dir, "environ"), environ);
      writeFileSync(join(dir, "io"), io);
      symlinkSync(cwd, join(dir, "cwd"));
    };
    make(41, 40, UID, ["dd", "if=/dev/zero", "of=big.bin"], "PATH=/bin\0LATERDOG_CHAT=chat-a\0", "write_bytes: 9000\ncancelled_write_bytes: 1000\n");
    make(42, 1, 0, ["node", "/app/cloud/runtime/run.mjs"], "LATERDOG_CHAT=not-read\0", "write_bytes: 5\n");
    make(43, 40, UID, ["dd"], "LATERDOG_CHAT=chat-a\0", "write_bytes: 70000\n", "Z");
    mkdirSync(join(procDir, "self"));
    const found = readWriterProcesses(UID, procDir).sort((a, b) => a.pid - b.pid);
    expect(found).toEqual([
      { pid: 41, ppid: 40, group: 41, started: 41 * 7, uid: UID, argv: "dd if=/dev/zero of=big.bin", cwd, mark: "chat-a", written: 8000 },
      { pid: 42, ppid: 1, group: 2, started: 42 * 7, uid: 0, argv: "node /app/cloud/runtime/run.mjs", cwd: "", mark: null, written: null },
    ]);
  });
});

describe("telling engines from the commands dogs run", () => {
  it("knows every engine later.dog runs, however it was started", () => {
    for (const argv of [
      "claude --output-format stream-json",
      "node /usr/lib/node_modules/@anthropic-ai/claude-code/cli.js --print",
      "codex app-server",
      "codex-linux-sandbox --sandbox-policy x -- bash -lc ls",
      "node /usr/lib/node_modules/@google/gemini-cli/dist/index.js --experimental-acp",
      "gemini --experimental-acp",
      "/data/tools/antigravity-acp/linux-x64/versions/abc/agy_acp_server.par --acp",
      "/data/tools/antigravity-acp/linux-x64/versions/abc/localharness_external",
      "python3 -m kimi_cli --acp",
      "kimi --acp",
      "pi --mode rpc",
      "grok --acp",
      "cursor-agent --print",
      "opencode acp",
    ]) expect(looksLikeEngine(argv), argv).toBe(true);
  });

  it("does not take a dog's command for an engine", () => {
    for (const argv of ["dd if=/dev/zero of=big.bin", "node build.js", "python3 train.py", "cp -r a b", "bash -lc pnpm install", "pnpm install", "git clone https://example.test/a.git"]) {
      expect(looksLikeEngine(argv), argv).toBe(false);
    }
  });

  it("finds a process's chat by its mark, its work folder or its temp folder", () => {
    expect(chatOfProcess({ mark: "chat-a", cwd: "/elsewhere" }, scene)).toBe("chat-a");
    expect(chatOfProcess({ mark: null, cwd: "/data/task-workspaces/dog/chat-b/src" }, scene)).toBe("chat-b");
    expect(chatOfProcess({ mark: null, cwd: "/tmp/laterdog-chats/chat-c/build" }, scene)).toBe("chat-c");
    expect(chatOfProcess({ mark: null, cwd: "/data" }, scene)).toBeNull();
    expect(chatOfProcess({ mark: null, cwd: "" }, scene)).toBeNull();
  });
});

describe("the writers a full home may stop", () => {
  const table = [
    proc(1, 0, "/usr/bin/tini -- node /app/cloud/runtime/run.mjs", { uid: 0, written: null }),
    proc(10, 1, "node /app/cloud/runtime/run.mjs", { uid: 0, written: null }),
    proc(SELF, 10, "node /app/dist-server/index.js"),
    proc(200, SELF, "node /usr/lib/node_modules/@anthropic-ai/claude-code/cli.js", { mark: "chat-a", cwd: "/data/task-workspaces/dog/chat-a" }),
    proc(201, 200, "bash -c dd if=/dev/zero of=big.bin", { mark: "chat-a", cwd: "/data/task-workspaces/dog/chat-a" }),
    proc(202, 201, "dd if=/dev/zero of=big.bin", { mark: "chat-a", cwd: "/data/task-workspaces/dog/chat-a" }),
    proc(300, SELF, "gemini --experimental-acp", { cwd: "/data/task-workspaces/dog/chat-b" }),
    proc(301, 300, "node build.js", { cwd: "/data/task-workspaces/dog/chat-b" }),
    proc(400, SELF, "git -C /data/task-workspaces/dog/chat-a gc", { cwd: "/data/task-workspaces/dog/chat-a" }),
    proc(401, 400, "git pack-objects --all", { cwd: "/data/task-workspaces/dog/chat-a" }),
    proc(500, SELF, "bash -l", { cwd: "/data/task-workspaces/dog/chat-a" }),
    proc(501, 500, "cp -r a b", { cwd: "/data/task-workspaces/dog/chat-a" }),
    proc(600, 1, "python3 serve.py", { cwd: "/tmp/laterdog-chats/chat-c" }),
    proc(700, 10, "rsync -a /data /tmp/laterdog-sync", { uid: 0, written: null }),
    proc(800, 1, "sleep 1000", { cwd: "/" }),
  ];
  const everyone = new Map(table.map((entry) => [entry.pid, 64 * MB]));

  it("groups a dog's command with the processes under it and never takes an engine, the server, the runtime or the server's own work", () => {
    const jobs = writerJobs(table, everyone, scene);
    expect(jobs.map((job) => ({ root: job.root.pid, pids: job.pids.sort(), threadId: job.threadId }))).toEqual(expect.arrayContaining([
      { root: 201, pids: [201, 202], threadId: "chat-a" },
      { root: 301, pids: [301], threadId: "chat-b" },
      { root: 600, pids: [600], threadId: "chat-c" },
    ]));
    expect(jobs).toHaveLength(3);
    const taken = jobs.flatMap((job) => job.pids);
    for (const kept of [1, 10, SELF, 200, 300, 400, 401, 500, 501, 700, 800]) expect(taken, String(kept)).not.toContain(kept);
  });

  it("ranks jobs by what they wrote, adding up every process in the job", () => {
    const jobs = writerJobs(table, new Map([[201, 5 * MB], [202, 40 * MB], [301, 30 * MB], [600, 1 * MB]]), scene);
    expect(jobs.map((job) => [job.root.pid, job.writtenBytes])).toEqual([[201, 45 * MB], [301, 30 * MB], [600, MB]]);
  });

  it("never takes a process owned by someone else, even under a dog's command", () => {
    const jobs = writerJobs([...table, proc(900, 202, "sudo-thing", { uid: 0, mark: "chat-a" })], everyone, scene);
    expect(jobs.flatMap((job) => job.pids)).not.toContain(900);
  });
});

describe("stopping a writer at a full home", () => {
  function guard(options: { space: () => HomeSpace | null; table: () => WriterProcess[]; chatBytes?: (threadId: string) => number | null; computers?: boolean }) {
    let now = 0;
    const signals: Array<[number, string]> = [];
    const alive = new Set<number>();
    const later: Array<{ run: () => void; at: number }> = [];
    const stopped: WriterStopped[] = [];
    const logged: string[] = [];
    let reads = 0;
    const check = writerStop({
      space: options.space,
      processes: () => { reads += 1; return options.table(); },
      chatBytes: options.chatBytes,
      computers: () => options.computers ?? true,
      signal: (pid, signal) => {
        signals.push([pid, String(signal)]);
        if (signal === "SIGKILL") alive.delete(pid);
        return signal === 0 ? alive.has(pid) : true;
      },
      stopped: (stop) => stopped.push(stop),
      log: (line) => logged.push(line),
      roots: ROOTS,
      tempRoot: TEMP,
      self: SELF,
      uid: UID,
      now: () => now,
      later: (run, ms) => { later.push({ run, at: now + ms }); },
    });
    return {
      check: () => check.check(),
      wait: (ms: number) => {
        now += ms;
        for (const due of later.splice(0).filter((entry) => entry.at <= now)) due.run();
      },
      signals, alive, stopped, logged, reads: () => reads,
      terms: () => signals.filter(([, signal]) => signal === "SIGTERM").map(([pid]) => pid),
    };
  }

  function writing(written: Record<number, number>, more: Record<number, Partial<WriterProcess>> = {}) {
    return [
      proc(SELF, 1, "node /app/dist-server/index.js", { written: written[SELF] ?? 0, ...more[SELF] }),
      proc(200, SELF, "claude --print", { mark: "chat-a", written: written[200] ?? 0, ...more[200] }),
      proc(201, 200, "bash -c dd if=/dev/zero of=big.bin", { mark: "chat-a", written: written[201] ?? 0, ...more[201] }),
      proc(202, 201, "dd if=/dev/zero of=big.bin", { mark: "chat-a", written: written[202] ?? 0, ...more[202] }),
      proc(300, SELF, "gemini --experimental-acp", { cwd: "/data/task-workspaces/dog/chat-b", written: written[300] ?? 0, ...more[300] }),
      proc(301, 300, "node fill.js", { cwd: "/data/task-workspaces/dog/chat-b", written: written[301] ?? 0, ...more[301] }),
    ];
  }

  function filling(share: number) {
    const disk = { share, taken: 0 };
    return {
      disk,
      space: () => homeAt(disk.share, disk.taken),
      write: (bytes: number) => { disk.taken += bytes; },
    };
  }

  it("never looks at /proc while the home has room", () => {
    const watch = guard({ space: () => ROOM, table: () => writing({}) });
    for (let at = 0; at < 10; at += 1) {
      expect(watch.check()).toBeNull();
      watch.wait(2_000);
    }
    expect(watch.reads()).toBe(0);
  });

  it("looks at /proc at most every 10 s when tight and stops nothing", () => {
    let written = 0;
    const watch = guard({ space: () => TIGHT, table: () => writing({ 202: written }) });
    for (let at = 0; at < 15; at += 1) {
      written += 100 * MB;
      expect(watch.check()).toBeNull();
      watch.wait(2_000);
    }
    expect(watch.reads()).toBe(3);
    expect(WRITER_LOOK_MS).toBe(10_000);
    expect(watch.signals).toEqual([]);
  });

  it("stops the fastest writer of the chat over its quota, not the faster one in a chat under it, and tells the turn why", () => {
    const home = filling(0.12);
    const totals = { 202: 0, 301: 0 };
    const watch = guard({
      space: home.space,
      table: () => writing(totals),
      chatBytes: (threadId) => (threadId === "chat-a" ? FULL.quotaBytes + GB : 100 * MB),
    });
    expect(watch.check()).toBeNull();
    home.disk.share = 0.03;
    totals[202] += 200 * MB;
    totals[301] += 900 * MB;
    watch.wait(WRITER_LOOK_MS);
    watch.alive.add(202);
    const stop = watch.check()!;
    expect(stop.job.root.pid).toBe(201);
    expect(stop.job.threadId).toBe("chat-a");
    expect(stop.overQuota).toBe(true);
    expect(watch.terms().sort()).toEqual([201, 202]);
    expect(stop.line).toMatch(/^later\.dog stopped "bash -c dd if=\/dev\/zero of=big\.bin" \(pid 201 and 1 more\): the home's disk is nearly full and this chat's files on the home hold \d\.\d GB of its \d\.\d GB, 200 MB in the last 10 s\. Run work that writes large files on your own cloud computer with run_on_computer, or remove what this chat no longer needs before running it again\.$/);
    expect(watch.stopped).toEqual([stop]);
    expect(watch.logged).toEqual([`laterdog home: ${stop.line}`]);
    watch.wait(WRITER_STOP_GRACE_MS);
    expect(watch.signals.filter(([, signal]) => signal === "SIGKILL")).toEqual([[202, "SIGKILL"]]);
  });

  it("stops the fastest writer when no chat is over its quota, and leaves out the computer when there is none", () => {
    const home = filling(0.12);
    let written = 0;
    const watch = guard({ space: home.space, table: () => writing({ 301: written }), chatBytes: () => 0, computers: false });
    watch.check();
    home.disk.share = 0.03;
    written = 300 * MB;
    watch.wait(WRITER_LOOK_MS);
    const stop = watch.check()!;
    expect(stop.job.root.pid).toBe(301);
    expect(stop.overQuota).toBe(false);
    expect(stop.line).toBe("later.dog stopped \"node fill.js\" (pid 301): the home's disk is nearly full and it was writing the most, 300 MB in the last 10 s. Remove what this chat no longer needs before running it again.");
  });

  it("never signals an engine or the server, however much they write", () => {
    const home = filling(0.12);
    const totals: Record<number, number> = { [SELF]: 0, 200: 0, 300: 0 };
    const watch = guard({ space: home.space, table: () => writing(totals), chatBytes: () => FULL.quotaBytes * 2 });
    watch.check();
    home.disk.share = 0.03;
    for (let round = 0; round < 5; round += 1) {
      totals[SELF]! += 2 * GB;
      totals[200]! += 2 * GB;
      totals[300]! += 2 * GB;
      home.write(64 * MB);
      watch.wait(WRITER_LOOK_MS);
      expect(watch.check()).toBeNull();
    }
    expect(watch.signals).toEqual([]);
  });

  it("waits for a second look when the home jumps from room straight to full, and ignores small writers", () => {
    const home = filling(0.4);
    let written = 0;
    const watch = guard({ space: home.space, table: () => writing({ 202: written }) });
    expect(watch.check()).toBeNull();
    home.disk.share = 0.03;
    written = 100 * MB;
    expect(watch.check()).toBeNull();
    expect(watch.reads()).toBe(1);
    written += 4 * MB;
    home.write(4 * MB);
    watch.wait(WRITER_LOOK_MS);
    expect(watch.check()).toBeNull();
    written += 200 * MB;
    home.write(200 * MB);
    watch.wait(WRITER_LOOK_MS);
    expect(watch.check()?.job.root.pid).toBe(201);
  });

  it("looks at once when the home becomes full, without waiting out the 10 s between looks", () => {
    const home = filling(0.12);
    let written = 0;
    const watch = guard({ space: home.space, table: () => writing({ 202: written }), chatBytes: () => 0 });
    expect(watch.check()).toBeNull();
    watch.wait(2_000);
    written += 800 * MB;
    expect(watch.check()).toBeNull();
    expect(watch.reads()).toBe(1);
    watch.wait(2_000);
    home.disk.share = 0.03;
    written += 800 * MB;
    home.write(800 * MB);
    const stop = watch.check();
    expect(stop?.job.root.pid).toBe(201);
    expect(stop?.line).toContain("1.6 GB in the last 4 s");
    expect(watch.reads()).toBe(2);
    expect(watch.terms().sort()).toEqual([201, 202]);
  });

  it("takes its second look 2 s after the first when the home jumps from room straight to full, then goes back to every 10 s", () => {
    const home = filling(0.4);
    let written = 0;
    const watch = guard({ space: home.space, table: () => writing({ 202: written }), chatBytes: () => 0 });
    expect(watch.check()).toBeNull();
    home.disk.share = 0.03;
    expect(watch.check()).toBeNull();
    expect(watch.reads()).toBe(1);
    expect(WRITER_QUICK_LOOK_MS).toBe(2_000);
    watch.wait(WRITER_QUICK_LOOK_MS);
    written += 2 * MB;
    home.write(2 * MB);
    expect(watch.check()).toBeNull();
    expect(watch.reads()).toBe(2);
    watch.wait(WRITER_QUICK_LOOK_MS);
    written += 400 * MB;
    home.write(400 * MB);
    expect(watch.check()).toBeNull();
    expect(watch.reads()).toBe(2);
    watch.wait(WRITER_LOOK_MS - WRITER_QUICK_LOOK_MS);
    expect(watch.check()?.job.root.pid).toBe(201);
    expect(watch.reads()).toBe(3);
  });

  it("stops nothing at a full home whose free space is not shrinking, as when a command rewrites the same file", () => {
    const home = filling(0.03);
    let written = 0;
    const watch = guard({ space: home.space, table: () => writing({ 202: written }) });
    watch.check();
    for (let round = 0; round < 4; round += 1) {
      written += GB;
      watch.wait(WRITER_LOOK_MS);
      expect(watch.check()).toBeNull();
    }
    expect(watch.signals).toEqual([]);
  });

  it("does not take the save copy later.dog makes for a dog filling the disk", () => {
    let saving = 0;
    const space = () => homeAt(0.03, saving, saving);
    let written = 0;
    const watch = guard({ space, table: () => writing({ 202: written }) });
    watch.check();
    saving = 600 * MB;
    written = 300 * MB;
    watch.wait(WRITER_LOOK_MS);
    expect(watch.check()).toBeNull();
    expect(watch.signals).toEqual([]);
  });

  it("stops a command only once, and stops nothing more while the home is back below full, then again once it is full", () => {
    const home = filling(0.03);
    const totals: Record<number, number> = { 202: 0, 301: 0 };
    let restarted: Record<number, Partial<WriterProcess>> = {};
    const watch = guard({ space: home.space, table: () => writing(totals, restarted), chatBytes: () => 0 });
    const round = (bytes: Record<number, number>) => {
      for (const [pid, more] of Object.entries(bytes)) totals[Number(pid)]! += more;
      home.write(20 * MB);
      watch.wait(WRITER_LOOK_MS);
      return watch.check();
    };
    watch.check();
    expect(round({ 202: 500 * MB, 301: 100 * MB })?.job.root.pid).toBe(201);
    expect(round({ 202: 500 * MB, 301: 100 * MB })?.job.root.pid).toBe(301);
    expect(watch.stopped.map((stop) => stop.job.root.pid)).toEqual([201, 301]);
    home.disk.share = 0.12;
    home.disk.taken = 0;
    expect(round({ 202: 500 * MB, 301: 500 * MB })).toBeNull();
    expect(round({ 202: 500 * MB, 301: 500 * MB })).toBeNull();
    expect(watch.stopped).toHaveLength(2);
    home.disk.share = 0.03;
    home.disk.taken = 0;
    restarted = { 201: { started: 9_998 }, 202: { started: 9_999 } };
    expect(round({ 202: 400 * MB })?.job.root.pid).toBe(201);
    expect(watch.stopped.map((stop) => stop.job.root.pid)).toEqual([201, 301, 201]);
  });

  it("forgets its last look once the home has room again, so an old count never gets a dog stopped", () => {
    const home = filling(0.12);
    let written = 0;
    const watch = guard({ space: home.space, table: () => writing({ 202: written }) });
    watch.check();
    home.disk.share = 0.4;
    written = 5 * GB;
    watch.wait(WRITER_LOOK_MS);
    watch.check();
    home.disk.share = 0.03;
    home.disk.taken = 0;
    watch.wait(WRITER_LOOK_MS);
    expect(watch.check()).toBeNull();
    expect(watch.signals).toEqual([]);
  });

  it("says nothing about a home it cannot read", () => {
    const watch = guard({ space: () => null, table: () => writing({ 202: 10 * GB }) });
    expect(watch.check()).toBeNull();
    expect(watch.reads()).toBe(0);
  });

  it("stops a command that leads its own process group as a whole group, children it starts later included", () => {
    const home = filling(0.12);
    let written = 0;
    const own = { 201: { group: 201 }, 202: { group: 201 } };
    const watch = guard({ space: home.space, table: () => writing({ 202: written }, own) });
    watch.check();
    home.disk.share = 0.03;
    written = 300 * MB;
    watch.wait(WRITER_LOOK_MS);
    watch.alive.add(-201);
    expect(watch.check()?.job.root.pid).toBe(201);
    expect(watch.terms()).toEqual([-201]);
    watch.wait(WRITER_STOP_GRACE_MS);
    expect(watch.signals).toEqual([[-201, "SIGTERM"], [-201, "0"], [-201, "SIGKILL"]]);
  });

  it("signals process by process when the command's group also holds an engine or the server", () => {
    const job = (root: WriterProcess, pids: number[]) => ({ root, pids, threadId: "chat-a", writtenBytes: GB });
    const leader = proc(201, 200, "bash -c make", { group: 201 });
    const all = [proc(200, SELF, "claude --print", { group: 201 }), leader, proc(202, 201, "cc", { group: 201 })];
    expect(wholeGroup(job(leader, [201, 202]), all)).toBeNull();
    expect(wholeGroup(job(leader, [201, 202]), all.slice(1))).toBe(201);
    expect(wholeGroup(job(proc(202, 201, "cc", { group: 201 }), [202]), all.slice(1))).toBeNull();
  });
});

describe("the line a stopped writer leaves in the turn", () => {
  it("names the command, how much it wrote and what to do next, without a long command running on", () => {
    const job = { root: proc(5, 1, `python3 ${"x".repeat(300)}`), pids: [5], threadId: "chat", writtenBytes: 2 * GB };
    const line = stopLine(job, 10, null, true);
    expect(line).not.toContain("x".repeat(200));
    expect(line).toMatch(/^later\.dog stopped "python3 x+" \(pid 5\): the home's disk is nearly full and it was writing the most, 2\.0 GB in the last 10 s\./);
    expect(line).toMatch(/run_on_computer/);
  });
});
