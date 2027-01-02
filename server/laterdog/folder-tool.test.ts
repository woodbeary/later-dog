import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { folderToolShell, runFolderCommand } from "./engine-folder-process.ts";
import { guestFolderDir } from "./engine-folder-sync.ts";
import { BUSY_PREFIX, FOLDER_TIMEOUT_PREFIX, pidAlive, writeHolder } from "./folder-lock-holder.ts";
import { folderToolSwitchedOff, homeFolderTool } from "./folder-tool.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function place() {
  const dir = mkdtempSync(join(tmpdir(), "folder-tool-"));
  dirs.push(dir);
  const log = join(dir, "calls.log");
  const script = (name: string, body: string) => {
    const path = join(dir, name);
    writeFileSync(path, `#!/bin/sh\necho ${name} "$@" >> ${log}\n${body}\n`);
    chmodSync(path, 0o700);
    return path;
  };
  const helper = join(dir, "helper.mjs");
  writeFileSync(helper, `import { appendFileSync } from "node:fs";\nfor await (const _ of process.stdin) {}\nappendFileSync(${JSON.stringify(log)}, "node " + process.argv.slice(2).join(" ") + "\\n");\nprocess.stdout.write(JSON.stringify({ revision: "from-node", manifest: "m", changed: false }) + "\\n");\n`);
  const calls = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
  return { dir, script, helper, calls };
}

const binding = { path: "/data/work", grant: { baseUrl: "https://home.example/api/work-folders/v1/dog/work", guestId: "cmp_a", accessToken: "a", refreshToken: "r", expiresAt: 1 } };

describe("the folder tool switch", () => {
  it("reads the home's off switch from a file saying node", () => {
    const { dir } = place();
    expect(folderToolSwitchedOff(dir)).toBe(false);
    writeFileSync(join(dir, "folder-tool"), "node\n");
    expect(folderToolSwitchedOff(dir)).toBe(true);
  });

  it("offers the packaged tool only while it exists and the switch is on", () => {
    const { dir } = place();
    const tool = join(dir, "laterdog-folder");
    expect(homeFolderTool({ LATERDOG_FOLDER_TOOL: tool }, dir)).toBeUndefined();
    writeFileSync(tool, "binary");
    expect(homeFolderTool({ LATERDOG_FOLDER_TOOL: tool }, dir)?.toString()).toBe("binary");
    writeFileSync(join(dir, "folder-tool"), "node");
    expect(homeFolderTool({ LATERDOG_FOLDER_TOOL: tool }, dir)).toBeUndefined();
  });
});

describe("a folder call on a dog's computer", () => {
  it("uses the native tool and keeps its result", async () => {
    const { script, helper, calls } = place();
    const native = script("native", `cat >/dev/null; echo '{"revision":"from-native","manifest":"m","changed":true}'`);
    const receipt = await runFolderCommand("hydrate", binding, { entry: helper, native });
    expect(receipt.revision).toBe("from-native");
    expect(calls()).toEqual(["native hydrate /data/work"]);
  });

  it("runs the same call on node when the native tool crashes", async () => {
    const { script, helper, calls } = place();
    const native = script("native", "cat >/dev/null; kill -ABRT $$");
    const receipt = await runFolderCommand("checkpoint", binding, { entry: helper, native });
    expect(receipt.revision).toBe("from-node");
    expect(calls()).toEqual(["native checkpoint /data/work", "node checkpoint /data/work"]);
  });

  it("runs the same call on node when the native tool is missing", async () => {
    const { dir, helper, calls } = place();
    const receipt = await runFolderCommand("hydrate", binding, { entry: helper, native: join(dir, "absent") });
    expect(receipt.revision).toBe("from-node");
    expect(calls()).toEqual(["node hydrate /data/work"]);
  });

  it("reports a folder refusal from the native tool without running it again", async () => {
    const { script, helper, calls } = place();
    const native = script("native", "cat >/dev/null; echo 'Working folder changed on both the computer and durable storage: a' >&2; exit 1");
    await expect(runFolderCommand("checkpoint", binding, { entry: helper, native })).rejects.toThrow("changed on both");
    expect(calls()).toEqual(["native checkpoint /data/work"]);
  });

  it("stays on node while the home's switch is off", async () => {
    const { helper, calls } = place();
    await runFolderCommand("hydrate", binding, { entry: helper });
    expect(calls()).toEqual(["node hydrate /data/work"]);
  });

  it("bounds a wedged native folder command, kills its whole process group, and does not re-hang on node", async () => {
    const { dir, script, helper, calls } = place();
    const childPidFile = join(dir, "grandchild.pid");
    const native = script("native", `cat >/dev/null; sleep 30 & echo $! > ${childPidFile}; wait`);
    await expect(runFolderCommand("checkpoint", binding, { entry: helper, native, timeoutMs: 250, stallMs: 10_000 })).rejects.toThrow(FOLDER_TIMEOUT_PREFIX);
    expect(calls()).toEqual(["native checkpoint /data/work"]);
    await new Promise((resolve) => setTimeout(resolve, 150));
    const grandchildPid = Number(readFileSync(childPidFile, "utf8").trim());
    expect(grandchildPid).toBeGreaterThan(1);
    expect(pidAlive(grandchildPid)).toBe(false);
  });

  it("keeps a progressing folder command alive past stallMs and times it out once progress stops", async () => {
    const { script, helper } = place();
    const progressing = script("progressing", `cat >/dev/null; for i in 1 2 3; do echo folder-progress >&2; sleep 0.12; done; echo '{"revision":"ok","manifest":"m","changed":true}'`);
    const receipt = await runFolderCommand("checkpoint", binding, { entry: helper, native: progressing, timeoutMs: 5_000, stallMs: 280 });
    expect(receipt.revision).toBe("ok");

    const stalled = script("stalled", `cat >/dev/null; echo folder-progress >&2; sleep 10`);
    await expect(runFolderCommand("checkpoint", binding, { entry: helper, native: stalled, timeoutMs: 5_000, stallMs: 220 })).rejects.toThrow("without progress");
  });

  it("reclaims a stale lock after a busy error and retries once to succeed", async () => {
    const { dir, script, helper, calls } = place();
    const state = join(dir, "state");
    const lockDir = guestFolderDir(binding.path, state);
    mkdirSync(lockDir, { recursive: true });
    writeHolder(lockDir, { pid: 55555, program: "helper-native", action: "locked", startedAt: Date.now() - 45 * 60_000 });
    const marker = join(dir, "ran-once");
    const native = script("native", `cat >/dev/null; if test ! -f ${marker}; then touch ${marker}; echo '${BUSY_PREFIX}/data/work; held by helper-native since 4:45 AM UTC (pid 55555, locked, 45 min)' >&2; exit 1; fi; echo '{"revision":"recovered","manifest":"m","changed":true}'`);
    let callsToReclaim = 0;
    const receipt = await runFolderCommand("hydrate", binding, {
      entry: helper,
      native,
      state,
      reclaim: async () => {
        callsToReclaim += 1;
        if (callsToReclaim === 1) return { status: "healthy", holder: { pid: 55555, program: "helper-native", action: "locked", startedAt: Date.now() } };
        return { status: "reclaimed", holder: { pid: 55555, program: "helper-native", action: "locked", startedAt: 0 }, forced: false };
      },
    });
    expect(receipt.revision).toBe("recovered");
    expect(callsToReclaim).toBe(2);
    expect(calls()).toEqual([`native hydrate /data/work ${state}`, `native hydrate /data/work ${state}`]);
  });
});

describe("a folder command the home runs on a computer", () => {
  const shell = (args: string[], native: boolean, paths: { helper: string; tool: string; off: string }) =>
    spawnSync("sh", ["-c", folderToolShell(args, native, { ...paths, node: process.execPath })], { encoding: "utf8", input: "" });

  it("runs the native tool, and node only after a crash", () => {
    const { dir, script, helper, calls } = place();
    const off = join(dir, "off");
    const good = script("good", `echo '{"ok":true}'`);
    expect(shell(["retire-empty", "/data/x"], true, { helper, tool: good, off }).stdout.trim()).toBe('{"ok":true}');
    const crash = script("crash", "kill -SEGV $$");
    const after = shell(["retire-empty", "/data/x"], true, { helper, tool: crash, off });
    expect(after.status).toBe(0);
    expect(calls()).toEqual(["good retire-empty /data/x", "crash retire-empty /data/x", "node retire-empty /data/x"]);
  });

  it("keeps a refusal from the native tool and runs node when switched off or marked off", () => {
    const { dir, script, helper, calls } = place();
    const off = join(dir, "off");
    const refuse = script("refuse", "echo refused >&2; exit 1");
    expect(shell(["turn-files", "abc"], true, { helper, tool: refuse, off }).status).toBe(1);
    shell(["turn-files", "abc"], false, { helper, tool: refuse, off });
    mkdirSync(off);
    shell(["turn-files", "abc"], true, { helper, tool: refuse, off });
    expect(calls()).toEqual(["refuse turn-files abc", "node turn-files abc", "node turn-files abc"]);
  });
});
