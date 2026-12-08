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
  liveHolder,
  lockTrySeconds,
  readHolder,
  removeHolder,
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
