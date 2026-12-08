import { afterEach, describe, expect, it } from "vitest";
import { FIRST_DOG_UID, reapScript, streamRoot } from "../src/box-machine";

const childProcessModule = "node:child_process";
const fsModule = "node:fs";
const osModule = "node:os";
const pathModule = "node:path";
const processModule = "node:process";
const { spawn, spawnSync } = await import(childProcessModule);
const { existsSync, mkdtempSync, readFileSync, rmSync } = await import(fsModule);
const { tmpdir } = await import(osModule);
const { join } = await import(pathModule);
const { getuid, kill, platform } = await import(processModule);

const uid = getuid?.() ?? 0;
const onLinux = platform === "linux" && spawnSync("python3", ["-c", "pass"]).status === 0 && (uid === 1000 || uid >= FIRST_DOG_UID);
const started: number[] = [];
const scratch: string[] = [];

afterEach(() => {
  for (const pid of started.splice(0)) { try { kill(pid, "SIGKILL"); } catch {} }
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function alive(pid: number): boolean {
  try { return !/^\d+ \(.*\) Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8")); } catch { return false; }
}

async function until(check: () => boolean): Promise<void> {
  const end = Date.now() + 10_000;
  while (!check()) {
    if (Date.now() > end) throw new Error("the processes did not start in time");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function connection(instance: string, dir: string): Promise<{ root: number; child: number; nohup: number; detached: number }> {
  const work = `sleep 300 & echo $! > ${dir}/child; nohup sleep 301 > /dev/null 2>&1 & echo $! > ${dir}/nohup; setsid sleep 302 & echo $! > ${dir}/detached; wait`;
  const [command, ...args] = streamRoot(instance, ["timeout", "120s", "bash", "-c", work]);
  const root = spawn(command!, args, { stdio: "ignore" });
  started.push(root.pid!);
  await until(() => ["child", "nohup", "detached"].every((name) => existsSync(join(dir, name)) && readFileSync(join(dir, name), "utf8").trim() !== ""));
  const read = (name: string) => Number(readFileSync(join(dir, name), "utf8").trim());
  const pids = { root: root.pid!, child: read("child"), nohup: read("nohup"), detached: read("detached") };
  started.push(pids.child, pids.nohup, pids.detached);
  return pids;
}

async function finishedConnection(instance: string, dir: string): Promise<number> {
  const [command, ...args] = streamRoot(instance, ["timeout", "120s", "bash", "-c", `nohup sleep 304 > /dev/null 2>&1 & echo $! > ${dir}/kept`]);
  const root = spawn(command!, args, { stdio: "ignore" });
  await new Promise((resolve) => root.on("exit", resolve));
  await until(() => existsSync(join(dir, "kept")) && readFileSync(join(dir, "kept"), "utf8").trim() !== "");
  const kept = Number(readFileSync(join(dir, "kept"), "utf8").trim());
  started.push(kept);
  return kept;
}

describe("the box's cleanup after its object restarts", () => {
  it.skipIf(!onLinux)("on Linux, ends the whole group of a connection an earlier object left open, and leaves detached work, what a finished connection left running, the current object's connections and jobs running", async () => {
    const earlier = mkdtempSync(join(tmpdir(), "box-reap-earlier-"));
    const finished = mkdtempSync(join(tmpdir(), "box-reap-finished-"));
    const current = mkdtempSync(join(tmpdir(), "box-reap-current-"));
    scratch.push(earlier, finished, current);
    const kept = await finishedConnection("object-earlier", finished);
    const left = await connection("object-earlier", earlier);
    const open = await connection("object-current", current);
    const job = spawn("setsid", ["sleep", "303"], { stdio: "ignore" });
    started.push(job.pid!);
    await until(() => alive(job.pid!));

    const reaped = spawnSync("bash", ["-c", reapScript("object-current")], { encoding: "utf8", timeout: 30_000 });

    expect(reaped.status).toBe(0);
    expect(reaped.stdout.trim()).toBe("reaped 4");
    expect([left.root, left.child, left.nohup].map(alive)).toEqual([false, false, false]);
    expect(alive(left.detached)).toBe(true);
    expect(alive(kept)).toBe(true);
    expect([open.root, open.child, open.nohup, open.detached].map(alive)).toEqual([true, true, true, true]);
    expect(alive(job.pid!)).toBe(true);
  }, 40_000);
});
