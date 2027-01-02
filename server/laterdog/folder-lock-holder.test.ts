import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { FolderBusy, runLocked } from "./engine-folder-cli.ts";
import { guestFolderDir } from "./engine-folder-sync.ts";
import {
  busyMessage,
  CHECKOUT_HOLDER,
  CHECKOUT_LOCK,
  checkoutLockArgs,
  clockTime,
  hasActiveApply,
  isFolderHolderCommand,
  isHolderStale,
  liveHolder,
  lockTrySeconds,
  readHolder,
  reclaimStaleLock,
  removeHolder,
  touchHolder,
  writeHolder,
} from "./folder-lock-holder.ts";

const FLOCK_STAND_IN = `#!/usr/bin/env python3
import fcntl, os, sys, time
args = sys.argv[1:]
close = False
timeout = None
conflict = 1
while args and args[0].startswith("-"):
    flag = args.pop(0)
    if flag == "--close":
        close = True
    elif flag in ("--timeout", "-w"):
        timeout = float(args.pop(0))
    elif flag == "--conflict-exit-code":
        conflict = int(args.pop(0))
lock = args.pop(0)
fd = os.open(lock, os.O_RDONLY | os.O_CREAT, 0o600)
deadline = time.time() + (timeout if timeout is not None else 1e9)
while True:
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        break
    except BlockingIOError:
        if time.time() >= deadline:
            sys.exit(conflict)
        time.sleep(0.05)
os.set_inheritable(fd, True)
pid = os.fork()
if pid == 0:
    if close:
        os.close(fd)
    os.execvp(args[0], args)
_, status = os.waitpid(pid, 0)
sys.exit(os.waitstatus_to_exitcode(status))
`;

const made: string[] = [];
const strays: number[] = [];
const children: ChildProcess[] = [];
const savedPath = process.env.PATH;
let root = "";

function scratch(): string {
  const dir = mkdtempSync(join(root, "lock-"));
  made.push(dir);
  return dir;
}

function hasFlock(): boolean {
  return (savedPath ?? "").split(delimiter).some((dir) => dir && existsSync(join(dir, "flock")));
}

function run(command: string, args: string[]): Promise<{ code: number | null; stdout: string }> {
  return new Promise((done, fail) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "ignore"] });
    let stdout = "";
    child.stdout.on("data", (bytes) => { stdout += bytes.toString(); });
    child.once("error", fail);
    child.once("close", (code) => done({ code, stdout }));
  });
}

function holdLock(lock: string): Promise<ChildProcess> {
  return new Promise((done, fail) => {
    const child = spawn("flock", ["--exclusive", lock, "sh", "-c", "echo held; sleep 20"], { stdio: ["ignore", "pipe", "ignore"] });
    children.push(child);
    child.once("error", fail);
    child.stdout!.once("data", () => done(child));
  });
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "laterdog-folder-lock-"));
  if (!hasFlock()) {
    writeFileSync(join(root, "flock"), FLOCK_STAND_IN, { mode: 0o755 });
    chmodSync(join(root, "flock"), 0o755);
    process.env.PATH = `${root}${delimiter}${savedPath ?? ""}`;
  }
});

afterEach(() => {
  for (const pid of strays.splice(0)) {
    try { process.kill(pid, "SIGKILL"); } catch {}
  }
  for (const child of children.splice(0)) child.kill("SIGKILL");
});

afterAll(() => {
  process.env.PATH = savedPath;
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
});

describe("the working folder checkout lock", () => {
  it("closes its descriptor for the locked command and waits at most fifteen seconds a try", () => {
    expect(checkoutLockArgs("/w/checkout.lock", 15, ["node", "cli", "locked"])).toEqual([
      "--exclusive", "--close", "--timeout", "15", "--conflict-exit-code", "74", "/w/checkout.lock", "node", "cli", "locked",
    ]);
    expect(lockTrySeconds(120_000)).toBe(15);
    expect(lockTrySeconds(2_500)).toBe(3);
    expect(lockTrySeconds(-10)).toBe(1);
  });

  it("is free again once the locked command returns, even when it left a process running in the background", async () => {
    const lock = join(scratch(), CHECKOUT_LOCK);
    const started = await run("flock", checkoutLockArgs(lock, 1, ["sh", "-c", "sleep 20 > /dev/null 2>&1 & echo $!"]));
    strays.push(Number(started.stdout.trim()));
    expect(started.code).toBe(0);
    const next = await run("flock", ["--exclusive", "--timeout", "1", "--conflict-exit-code", "74", lock, "true"]);
    expect(next.code).toBe(0);
  });

  it("stays held by a background process when the descriptor is left open, which is how a folder stayed stuck", async () => {
    const lock = join(scratch(), CHECKOUT_LOCK);
    const started = await run("flock", ["--exclusive", "--timeout", "1", "--conflict-exit-code", "74", lock, "sh", "-c", "sleep 20 > /dev/null 2>&1 & echo $!"]);
    strays.push(Number(started.stdout.trim()));
    expect(started.code).toBe(0);
    const next = await run("flock", ["--exclusive", "--timeout", "1", "--conflict-exit-code", "74", lock, "true"]);
    expect(next.code).toBe(74);
  });
});

describe("the checkout holder record", () => {
  it("is written, read back and removed only by the process that wrote it", () => {
    const dir = scratch();
    const holder = { pid: process.pid, program: "node", action: "locked", startedAt: Date.parse("2026-12-06T21:02:00.000Z") };
    writeHolder(dir, holder);
    expect(readHolder(dir)).toEqual(holder);
    expect(liveHolder(dir)).toEqual(holder);
    removeHolder(dir, process.pid + 1);
    expect(existsSync(join(dir, CHECKOUT_HOLDER))).toBe(true);
    removeHolder(dir, process.pid);
    expect(existsSync(join(dir, CHECKOUT_HOLDER))).toBe(false);
  });

  it("is only a note, so a folder whose record directory is not made yet still checks out, as in the Rust tool", () => {
    const dir = join(scratch(), "not-made-yet");
    expect(() => writeHolder(dir, { pid: process.pid, program: "node", action: "locked", startedAt: 0 })).not.toThrow();
    expect(existsSync(dir)).toBe(false);
    expect(readHolder(dir)).toBeNull();
  });

  it("still fails loudly when the note cannot be written for any other reason", () => {
    const file = join(scratch(), "a-file");
    writeFileSync(file, "");
    expect(() => writeHolder(file, { pid: process.pid, program: "node", action: "locked", startedAt: 0 })).toThrow(/ENOTDIR/);
  });

  it("is not reported as a live holder when its process is gone", () => {
    const dir = scratch();
    writeHolder(dir, { pid: 4_000_000, program: "node", action: "locked", startedAt: 0 });
    expect(readHolder(dir)?.pid).toBe(4_000_000);
    expect(liveHolder(dir, () => false)).toBeNull();
    expect(busyMessage("/w/a", liveHolder(dir, () => false))).toBe("Another checkout still holds this working folder: /w/a; no live holder is recorded");
  });

  it("names the holder, its start in UTC, its pid and how long it has held the folder", () => {
    const startedAt = Date.parse("2026-12-06T21:02:00.000Z");
    expect(busyMessage("/w/a", { pid: 1234, program: "node", action: "locked", startedAt }, startedAt + 192.5 * 60_000))
      .toBe("Another checkout still holds this working folder: /w/a; held by node since 9:02 PM UTC (pid 1234, locked, 192 min)");
    expect(clockTime(Date.parse("2026-12-06T00:05:00.000Z"))).toBe("12:05 AM UTC");
  });
});

describe("a checkout waiting on the folder", () => {
  const folderPath = "/w/interpreter";

  it("says who holds the folder when it gives up", async () => {
    const state = scratch();
    const dir = guestFolderDir(folderPath, state);
    mkdirSync(dir, { recursive: true });
    const holder = await holdLock(join(dir, CHECKOUT_LOCK));
    writeHolder(dir, { pid: holder.pid!, program: "node", action: "locked", startedAt: Date.now() - 12 * 60_000 - 1000 });
    const waiting = runLocked(folderPath, state, "", 500);
    await expect(waiting).rejects.toBeInstanceOf(FolderBusy);
    await expect(waiting).rejects.toThrow(new RegExp(`^Another checkout still holds this working folder: /w/interpreter; held by node since \\d{1,2}:\\d{2} [AP]M UTC \\(pid ${holder.pid}, locked, 12 min\\)$`));
  });

  it("does not name a holder whose process has ended", async () => {
    const state = scratch();
    const dir = guestFolderDir(folderPath, state);
    mkdirSync(dir, { recursive: true });
    const gone = await run(process.execPath, ["-e", "process.stdout.write(String(process.pid))"]);
    const holder = await holdLock(join(dir, CHECKOUT_LOCK));
    writeHolder(dir, { pid: Number(gone.stdout), program: "node", action: "locked", startedAt: Date.now() - 60 * 60_000 });
    expect(holder.pid).toBeGreaterThan(0);
    await expect(runLocked(folderPath, state, "", 500)).rejects.toThrow("Another checkout still holds this working folder: /w/interpreter; no live holder is recorded");
  });

  it("leaves no holder record behind once its own checkout has run", async () => {
    const state = scratch();
    await runLocked(folderPath, state, "", 20_000);
    const dir = guestFolderDir(folderPath, state);
    expect(existsSync(join(dir, CHECKOUT_LOCK))).toBe(true);
    expect(existsSync(join(dir, CHECKOUT_HOLDER))).toBe(false);
  }, 30_000);
});

describe("stale checkout lock detection and safe recovery", () => {
  it("touches a holder's updatedAt only when the same pid still owns the record", () => {
    const dir = scratch();
    const holder = { pid: process.pid, program: "node", action: "locked", startedAt: 1_000 };
    writeHolder(dir, holder);
    touchHolder(dir, holder, 5_000);
    expect(readHolder(dir)).toEqual({ ...holder, updatedAt: 5_000 });
    touchHolder(dir, { ...holder, pid: process.pid + 1 }, 9_000);
    expect(readHolder(dir)?.updatedAt).toBe(5_000);
  });

  it("verifies folder helper command lines and rejects unrelated processes", () => {
    const folder = "/data/.laterdog/task-workspaces/bot/chat";
    const nativeHolder = { pid: 233, program: "helper-native", action: "locked", startedAt: 0 };
    const nodeHolder = { pid: 444, program: "node", action: "save-locked", startedAt: 0 };
    expect(isFolderHolderCommand(["/home/dog/.laterdog-engine/work-folders/helper-native", "locked", folder, "/state"], nativeHolder, folder)).toBe(true);
    expect(isFolderHolderCommand(["/usr/bin/node", "/home/dog/.laterdog-engine/work-folders/helper.mjs", "save-locked", folder, "/state"], nodeHolder, folder)).toBe(true);
    expect(isFolderHolderCommand(["flock", "--exclusive", "/w/checkout.lock", "sh", "-c", "sleep 20"], nativeHolder, folder)).toBe(false);
    expect(isFolderHolderCommand(["/home/dog/.laterdog-engine/work-folders/helper-native", "locked", "/data/other", "/state"], nativeHolder, folder)).toBe(false);
    expect(isFolderHolderCommand(["/home/dog/.laterdog-engine/work-folders/helper-native", "hydrate", folder, "/state"], { ...nativeHolder, action: "hydrate" }, folder)).toBe(false);
  });

  it("preserves healthy checkouts, active applies, and unverified pids without signaling them", async () => {
    const dir = scratch();
    const workParent = scratch();
    const folder = join(workParent, "chat");
    mkdirSync(folder);
    const signaled: Array<[number, NodeJS.Signals]> = [];
    const signal = (pid: number, sig: NodeJS.Signals) => { signaled.push([pid, sig]); };
    const now = 1_000_000;
    const healthy = { pid: 7777, program: "helper-native", action: "locked", startedAt: now - 30_000 };
    writeHolder(dir, healthy);
    expect(isHolderStale(healthy, now, 300_000)).toBe(false);
    expect(await reclaimStaleLock(dir, folder, { now: () => now, maxHoldMs: 300_000, alive: () => true, verifyProcess: () => true, signal })).toEqual({ status: "healthy", holder: healthy });
    const stale = { pid: 8888, program: "helper-native", action: "locked", startedAt: now - 600_000 };
    writeHolder(dir, stale);
    expect(await reclaimStaleLock(dir, folder, { now: () => now, maxHoldMs: 300_000, alive: () => true, verifyProcess: () => false, signal })).toEqual({ status: "unverified", holder: stale });
    const staging = join(workParent, ".laterdog-work-update-abc");
    mkdirSync(staging);
    writeFileSync(join(staging, "recovery.json"), JSON.stringify({ folder, backups: {} }));
    expect(hasActiveApply(folder, Date.now(), 60_000)).toBe(true);
    expect(await reclaimStaleLock(dir, folder, { now: () => Date.now(), maxHoldMs: 1, alive: () => true, verifyProcess: () => true, signal })).toEqual({ status: "applying", holder: stale });
    expect(signaled).toEqual([]);
    expect(readHolder(dir)).toEqual(stale);
  });

  it("cleans up dead holder records and reclaims verified stale holders via SIGTERM or SIGKILL escalation", async () => {
    const dir = scratch();
    const dead = { pid: 9001, program: "helper-native", action: "locked", startedAt: 100 };
    writeHolder(dir, dead);
    expect(await reclaimStaleLock(dir, "/data/work", { alive: () => false })).toEqual({ status: "dead-record", holder: dead });
    expect(readHolder(dir)).toBeNull();

    const soft = { pid: 9002, program: "helper-native", action: "locked", startedAt: 100 };
    writeHolder(dir, soft);
    let softAlive = true;
    const softSignals: NodeJS.Signals[] = [];
    const softResult = await reclaimStaleLock(dir, "/data/work", {
      now: () => 500_000,
      maxHoldMs: 60_000,
      graceMs: 100,
      pollMs: 5,
      alive: () => softAlive,
      verifyProcess: () => true,
      isApplying: () => false,
      signal: (_pid, sig) => { softSignals.push(sig); if (sig === "SIGTERM") softAlive = false; },
    });
    expect(softResult).toEqual({ status: "reclaimed", holder: soft, forced: false });
    expect(softSignals).toEqual(["SIGTERM"]);
    expect(readHolder(dir)).toBeNull();

    const wedged = { pid: 9003, program: "helper-native", action: "locked", startedAt: 100 };
    writeHolder(dir, wedged);
    let wedgedAlive = true;
    const wedgedSignals: NodeJS.Signals[] = [];
    const wedgedResult = await reclaimStaleLock(dir, "/data/work", {
      now: () => 500_000,
      maxHoldMs: 60_000,
      graceMs: 30,
      killWaitMs: 100,
      pollMs: 5,
      alive: () => wedgedAlive,
      verifyProcess: () => true,
      isApplying: () => false,
      signal: (_pid, sig) => { wedgedSignals.push(sig); if (sig === "SIGKILL") wedgedAlive = false; },
    });
    expect(wedgedResult).toEqual({ status: "reclaimed", holder: wedged, forced: true });
    expect(wedgedSignals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(readHolder(dir)).toBeNull();
  });

  it("releases a real flock lock held by a wedged child process after reclaiming it", async () => {
    const state = scratch();
    const folder = "/w/wedged-recovery";
    const dir = guestFolderDir(folder, state);
    mkdirSync(dir, { recursive: true });
    const lock = join(dir, CHECKOUT_LOCK);
    const sleeper = await new Promise<{ flockChild: ChildProcess; innerPid: number }>((done, fail) => {
      const child = spawn(
        "flock",
        ["--exclusive", "--close", lock, process.execPath, "-e", "console.log(process.pid); setInterval(() => {}, 1000)"],
        { stdio: ["ignore", "pipe", "ignore"] },
      );
      children.push(child);
      child.once("error", fail);
      child.stdout!.once("data", (bytes) => done({ flockChild: child, innerPid: Number(bytes.toString().trim()) }));
    });
    writeHolder(dir, { pid: sleeper.innerPid, program: "helper-native", action: "locked", startedAt: Date.now() - 46 * 60_000 });
    const blocked = await run("flock", ["--exclusive", "--timeout", "0", "--conflict-exit-code", "74", lock, "true"]);
    expect(blocked.code).toBe(74);
    const result = await reclaimStaleLock(dir, folder, {
      maxHoldMs: 5 * 60_000,
      graceMs: 500,
      verifyProcess: (pid) => pid === sleeper.innerPid,
      isApplying: () => false,
    });
    expect(result.status).toBe("reclaimed");
    const freed = await run("flock", ["--exclusive", "--timeout", "2", "--conflict-exit-code", "74", lock, "true"]);
    expect(freed.code).toBe(0);
    sleeper.flockChild.kill("SIGKILL");
  });
});
