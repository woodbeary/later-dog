import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type PreviewMode, loopbackOnly, parsePreviewProcess, previewScriptArgs, previewScriptEnv } from "../src/preview-links";

const onLinux = process.platform === "linux" && spawnSync("setsid", ["--version"]).status === 0;
const SERVER = `exec node -e 'require("http").createServer((q, s) => s.end("served " + process.env.PORT)).listen(Number(process.env.PORT), process.env.HOST)'`;

let home = "";
let site = "";

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() => (typeof address === "object" && address ? resolve(address.port) : reject(new Error("no port"))));
    });
  });
}

function script(mode: PreviewMode, link: { id: string; port: number; cwd: string; command: string }, generation = 1, host?: string) {
  const [program, ...args] = previewScriptArgs(mode, link, generation);
  const env = { ...previewScriptEnv({ HOME: home, PATH: process.env.PATH ?? "/usr/bin:/bin" }, link), ...(host ? { HOST: host } : {}) };
  const ran = spawnSync(program!, args, { env, encoding: "utf8", timeout: 20_000 });
  expect(ran.status).toBe(0);
  return parsePreviewProcess(ran.stdout);
}

async function until<T>(read: () => T, done: (value: T) => boolean, ms = 10_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = read();
    if (done(value) || Date.now() > deadline) return value;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

const groupAlive = (pid: number) => spawnSync("kill", ["-0", "--", `-${pid}`]).status === 0;

describe.runIf(onLinux)("the start script on a Linux computer", () => {
  beforeAll(() => {
    home = mkdtempSync(join(tmpdir(), "laterdog-preview-"));
    site = join(home, "site");
    mkdirSync(site);
  });

  afterAll(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it("starts the command once in the link's folder, sees it listen on every address, and stops its whole group", async () => {
    const link = { id: "pv_aaaaaaaaaaaa", port: await freePort(), cwd: site, command: SERVER };
    const started = script("start", link);
    expect(started.state).toBe("started");
    const listening = await until(() => script("check", link), (seen) => seen.listening.length > 0);
    expect(listening.state).toBe("running");
    expect(loopbackOnly(listening.listening)).toBe(false);
    expect(await (await fetch(`http://127.0.0.1:${link.port}/`)).text()).toBe(`served ${link.port}`);
    expect(script("start", link).state).toBe("running");
    const pid = Number(spawnSync("cat", [join(home, ".laterdog/previews", `${link.id}.pid`)], { encoding: "utf8" }).stdout.split(" ")[1]);
    expect(groupAlive(pid)).toBe(true);
    expect(script("stop", link).state).toBe("none");
    expect(await until(() => groupAlive(pid), (alive) => !alive)).toBe(false);
    expect(script("check", link).state).toBe("none");
  });

  it("starts again after the computer restarts, since a pid from another generation is not its own", async () => {
    const link = { id: "pv_bbbbbbbbbbbb", port: await freePort(), cwd: site, command: SERVER };
    expect(script("start", link, 1).state).toBe("started");
    await until(() => script("check", link, 1), (seen) => seen.listening.length > 0);
    spawnSync("bash", ["-c", `read -r g p < "${join(home, ".laterdog/previews", `${link.id}.pid`)}"; kill -KILL -- "-$p"`]);
    expect(script("check", link, 2).state).toBe("none");
    expect(script("start", link, 2).state).toBe("started");
    expect((await until(() => script("check", link, 2), (seen) => seen.listening.length > 0)).state).toBe("running");
    script("stop", link, 2);
  });

  it("reports a command that ends, with its exit code and the end of its output, until asked to try again", async () => {
    const link = { id: "pv_cccccccccccc", port: await freePort(), cwd: site, command: "echo 'Error: Cannot find module vite' >&2; exit 3" };
    expect(script("start", link).state).toBe("started");
    const ended = await until(() => script("start", link), (seen) => seen.state === "exited");
    expect(ended).toMatchObject({ state: "exited", exitCode: 3 });
    expect(ended.log).toContain("Cannot find module vite");
    expect(script("retry", link).state).toBe("started");
    script("stop", link);
  });

  it("tells a server bound to 127.0.0.1 only, and a folder that is not there", async () => {
    const link = { id: "pv_dddddddddddd", port: await freePort(), cwd: site, command: SERVER };
    script("start", link, 1, "127.0.0.1");
    const seen = await until(() => script("check", link), (each) => each.listening.length > 0);
    expect(loopbackOnly(seen.listening)).toBe(true);
    script("stop", link);
    expect(script("start", { ...link, id: "pv_eeeeeeeeeeee", cwd: join(home, "missing") }).state).toBe("nofolder");
  });

  it("keeps the command out of the script, so quotes and dollars in it run as the dog wrote them", async () => {
    const link = { id: "pv_ffffffffffff", port: await freePort(), cwd: site, command: `printf '%s\\n' "it's \\$HOME and $(echo ok)"; exit 0` };
    script("start", link);
    const ended = await until(() => script("start", link), (seen) => seen.state === "exited");
    expect(ended.log).toBe(`it's $HOME and ok\n`);
  });
});
