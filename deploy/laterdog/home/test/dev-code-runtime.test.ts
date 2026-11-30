import { execFileSync } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEV_CODE_DRAIN_LEASE_MS, DEV_CODE_HAND_OVER_MS, devCodeWatcher, holdNewTurns, homeIdle, letNewTurnsStart, unpackDevCode } from "../runtime/dev-code.mjs";

function bundle(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "dev-code-src-"));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
  const archive = join(mkdtempSync(join(tmpdir(), "dev-code-tgz-")), "code.tgz");
  execFileSync("tar", ["-czf", archive, "-C", dir, "."]);
  const bytes = new Uint8Array(readFileSync(archive));
  return { bytes, hash: createHash("sha256").update(bytes).digest("hex") };
}

function image() {
  const base = mkdtempSync(join(tmpdir(), "dev-code-base-"));
  writeFileSync(join(base, "cloud-home-start.js"), "image launcher");
  mkdirSync(join(base, "drivers"));
  writeFileSync(join(base, "drivers", "kept.js"), "from the image");
  return base;
}

async function homeAnswering(secret: string, answer: () => { status: number; body: unknown }) {
  const server = createServer((req, res) => {
    const header = (name: string) => String(req.headers[name] ?? "");
    const expected = createHmac("sha256", secret).update(`v1\n${header("x-laterdog-cloud-timestamp")}\n${header("x-laterdog-cloud-nonce")}\nGET\n${req.url}`).digest("base64url");
    const { status, body } = header("x-laterdog-cloud-signature") === `v1=${expected}` && req.url === "/api/cloud/activity" ? answer() : { status: 401, body: { error: "invalid_signature" } };
    res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { port: (server.address() as AddressInfo).port, close: () => new Promise((resolve) => server.close(resolve)) };
}

describe("server code pushed to a test home", () => {
  it("lays the pushed files over the image's server and keeps the rest", async () => {
    const base = image();
    const root = mkdtempSync(join(tmpdir(), "dev-code-root-"));
    const { bytes, hash } = bundle({ "cloud-home-start.js": "pushed launcher" });
    const launcher = await unpackDevCode({ hash, bytes, base, root });
    expect(readFileSync(launcher, "utf8")).toBe("pushed launcher");
    expect(readFileSync(join(launcher, "..", "drivers", "kept.js"), "utf8")).toBe("from the image");
    expect(readFileSync(join(base, "cloud-home-start.js"), "utf8")).toBe("image launcher");
  });

  it("refuses a bundle whose bytes do not match the pointer", async () => {
    const { bytes } = bundle({ "cloud-home-start.js": "pushed" });
    await expect(unpackDevCode({ hash: "0".repeat(64), bytes, base: image(), root: mkdtempSync(join(tmpdir(), "r-")) })).rejects.toThrow(/does not match/);
  });

  it("starts on the pushed code it finds, then reports only a new push", async () => {
    const pushes = [bundle({ "cloud-home-start.js": "one" }), bundle({ "cloud-home-start.js": "two" })];
    let at = 0;
    const store = {
      devCode: async () => ({ hash: pushes[at]!.hash, label: `push ${at + 1}` }),
      devBundle: async (hash: string) => pushes.find((push) => push.hash === hash)!.bytes,
    };
    const logs: string[] = [];
    const watcher = devCodeWatcher({ store, base: image(), root: mkdtempSync(join(tmpdir(), "w-")), log: (line: string) => logs.push(line), onCode: async () => {} });
    const first = await watcher.first();
    expect(first?.label).toBe("push 1");
    expect(readFileSync(first!.launcher, "utf8")).toBe("one");
    expect(await watcher.first()).toBeNull();
    at = 1;
    const second = await watcher.first();
    expect(readFileSync(second!.launcher, "utf8")).toBe("two");
    expect(logs).toEqual([]);
  });

  it("never starts a pushed bundle that stopped before it first answered, at a start or as a switch", async () => {
    const bad = bundle({ "cloud-home-start.js": "crashes" });
    const store = { devCode: async () => ({ hash: bad.hash, label: "bad" }), devBundle: async () => bad.bytes };
    const logs: string[] = [];
    const switched: string[] = [];
    const watcher = devCodeWatcher({ store, base: image(), root: mkdtempSync(join(tmpdir(), "w-")), log: (line: string) => logs.push(line), onCode: async (next: { hash: string }) => { switched.push(next.hash); }, refuse: (hash: string) => hash === bad.hash });
    expect(await watcher.first()).toBeNull();
    expect(await watcher.tick()).toBe(false);
    expect(switched).toEqual([]);
    expect(logs).toEqual([`pushed server code ${bad.hash.slice(0, 12)} stopped before it first answered here, so it is not started again; push a fixed bundle`]);
  });

  function pushedHome(count: number) {
    const pushes = Array.from({ length: count }, (_, i) => bundle({ "cloud-home-start.js": `code ${i + 1}` }));
    const state = { pointer: pushes[0]!.hash as string | null, quiet: false, clock: 1_000, logs: [] as string[], switched: [] as string[], held: [] as string[], accept: true };
    const watcher = devCodeWatcher({
      store: { devCode: async () => state.pointer ? { hash: state.pointer } : null, devBundle: async (hash: string) => pushes.find((push) => push.hash === hash)!.bytes },
      base: image(), root: mkdtempSync(join(tmpdir(), "w-")), log: (line: string) => state.logs.push(line),
      onCode: async (next: { launcher: string }) => { state.switched.push(readFileSync(next.launcher, "utf8")); return state.accept; },
      idle: async () => state.quiet,
      drain: async (ms: number) => { state.held.push(`hold ${ms}`); },
      undrain: async () => { state.held.push("release"); },
      now: () => state.clock,
    });
    return { pushes, state, watcher, short: (i: number) => pushes[i]!.hash.slice(0, 12) };
  }

  it("switches at once, holding nothing, when no turn is running", async () => {
    const { pushes, state, watcher } = pushedHome(2);
    await watcher.first();
    state.pointer = pushes[1]!.hash;
    state.quiet = true;
    expect(await watcher.tick()).toBe(true);
    expect(state.switched).toEqual(["code 2"]);
    expect(state.held).toEqual([]);
    expect(await watcher.tick()).toBe(false);
  });

  it("holds new turns while running ones finish, renewing the hold, then switches once to the newest push", async () => {
    const { pushes, state, watcher, short } = pushedHome(3);
    await watcher.first();
    state.pointer = pushes[1]!.hash;
    expect(await watcher.tick()).toBe(false);
    state.pointer = pushes[2]!.hash;
    expect(await watcher.tick()).toBe(false);
    expect(await watcher.tick()).toBe(false);
    expect(state.switched).toEqual([]);
    expect(state.held).toEqual([`hold ${DEV_CODE_DRAIN_LEASE_MS}`, `hold ${DEV_CODE_DRAIN_LEASE_MS}`, `hold ${DEV_CODE_DRAIN_LEASE_MS}`]);
    expect(state.logs).toEqual([
      `pushed server code ${short(1)} waits for the turns already running to finish; new turns wait for the new server`,
      `pushed server code ${short(2)} replaces ${short(1)}, which had not switched yet`,
    ]);
    state.quiet = true;
    expect(await watcher.tick()).toBe(true);
    expect(await watcher.tick()).toBe(false);
    expect(state.switched).toEqual(["code 3"]);
  });

  it("hands turns still running over to the new server once the hold has lasted the hand-over wait", async () => {
    const { pushes, state, watcher, short } = pushedHome(2);
    await watcher.first();
    state.pointer = pushes[1]!.hash;
    expect(await watcher.tick()).toBe(false);
    state.clock += DEV_CODE_HAND_OVER_MS - 1;
    expect(await watcher.tick()).toBe(false);
    state.clock += 1;
    expect(await watcher.tick()).toBe(true);
    expect(state.switched).toEqual(["code 2"]);
    expect(state.logs.at(-1)).toBe(`pushed server code ${short(1)}: turns still running after 5 min are handed over, and the new server picks them up again`);
  });

  it("never cuts running turns before the hand-over wait, which is far shorter than the old 15 minutes of starting new turns", () => {
    expect(DEV_CODE_HAND_OVER_MS).toBe(5 * 60_000);
    expect(DEV_CODE_DRAIN_LEASE_MS).toBeLessThan(DEV_CODE_HAND_OVER_MS);
  });

  it("counts a home that cannot answer as busy", async () => {
    const { pushes, state, watcher } = pushedHome(2);
    await watcher.first();
    state.pointer = pushes[1]!.hash;
    const failing = devCodeWatcher({
      store: { devCode: async () => ({ hash: state.pointer! }), devBundle: async (hash: string) => pushes.find((push) => push.hash === hash)!.bytes },
      base: image(), root: mkdtempSync(join(tmpdir(), "w-")), log: () => {}, onCode: async () => { state.switched.push("switched"); },
      idle: async () => { throw new Error("connect ECONNREFUSED 127.0.0.1:8799"); },
    });
    state.pointer = pushes[0]!.hash;
    await failing.first();
    state.pointer = pushes[1]!.hash;
    expect(await failing.tick()).toBe(false);
    expect(state.switched).toEqual([]);
  });

  it("drops a waiting push and lets held turns start when the pointer goes back to the running code", async () => {
    const { pushes, state, watcher, short } = pushedHome(2);
    await watcher.first();
    state.pointer = pushes[1]!.hash;
    expect(await watcher.tick()).toBe(false);
    state.pointer = pushes[0]!.hash;
    expect(await watcher.tick()).toBe(false);
    state.quiet = true;
    expect(await watcher.tick()).toBe(false);
    expect(state.switched).toEqual([]);
    expect(state.held).toEqual([`hold ${DEV_CODE_DRAIN_LEASE_MS}`, "release"]);
    expect(state.logs.at(-1)).toBe(`pushed server code ${short(1)} is no longer the pushed code, so nothing switches and held turns start`);
    expect(watcher.waiting()).toBeNull();
  });

  it("drops a waiting push once pushed code is turned off", async () => {
    const { pushes, state, watcher } = pushedHome(2);
    await watcher.first();
    state.pointer = pushes[1]!.hash;
    expect(await watcher.tick()).toBe(false);
    state.pointer = null;
    state.quiet = true;
    expect(await watcher.tick()).toBe(false);
    expect(state.switched).toEqual([]);
    expect(state.held.at(-1)).toBe("release");
  });

  it("lets held turns start when the runtime refuses the new code", async () => {
    const { pushes, state, watcher } = pushedHome(2);
    await watcher.first();
    state.pointer = pushes[1]!.hash;
    state.accept = false;
    expect(await watcher.tick()).toBe(false);
    state.clock += DEV_CODE_HAND_OVER_MS;
    expect(await watcher.tick()).toBe(false);
    expect(state.switched).toEqual(["code 2"]);
    expect(state.held.at(-1)).toBe("release");
    expect(await watcher.tick()).toBe(false);
    expect(state.switched).toEqual(["code 2"]);
  });

  it("tells the server until when to hold new turns in a file others can read but only it can write, and removes it to let them start", async () => {
    const dir = mkdtempSync(join(tmpdir(), "drain-"));
    const path = join(dir, "laterdog-switch-drain.json");
    await holdNewTurns(path, 16_000);
    await holdNewTurns(path, 31_000);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ until: 31_000 });
    expect(statSync(path).mode & 0o777).toBe(0o644);
    expect(readdirSync(dir)).toEqual(["laterdog-switch-drain.json"]);
    letNewTurnsStart(path);
    letNewTurnsStart(path);
    expect(existsSync(path)).toBe(false);
  });

  it("asks the server it runs whether any dog is working, signed with the home's secret", async () => {
    const secret = "a-bootstrap-secret-long-enough-for-the-home-0123456789";
    let answer = { status: 200, body: { busy: true, nextAt: null } as unknown };
    const home = await homeAnswering(secret, () => answer);
    try {
      expect(await homeIdle({ secret, port: home.port })).toBe(false);
      answer = { status: 200, body: { busy: false, nextAt: null } };
      expect(await homeIdle({ secret, port: home.port })).toBe(true);
      expect(await homeIdle({ secret: "someone-else", port: home.port })).toBe(false);
      answer = { status: 503, body: { error: "busy" } };
      expect(await homeIdle({ secret, port: home.port })).toBe(false);
      answer = { status: 200, body: "not activity" };
      expect(await homeIdle({ secret, port: home.port })).toBe(false);
      answer = { status: 404, body: { error: "not found" } };
      expect(await homeIdle({ secret, port: home.port })).toBe(true);
      expect(await homeIdle({ secret: undefined, port: home.port })).toBe(true);
    } finally {
      await home.close();
    }
    await expect(homeIdle({ secret, port: home.port })).rejects.toThrow();
  });

  it("keeps running what it has when the store cannot be read", async () => {
    const logs: string[] = [];
    const store = { devCode: async () => { throw new Error("dev code read failed: 502"); }, devBundle: async () => new Uint8Array() };
    const watcher = devCodeWatcher({ store, base: image(), root: tmpdir(), log: (line: string) => logs.push(line), onCode: async () => {} });
    expect(await watcher.first()).toBeNull();
    expect(logs).toEqual(["pushed server code: dev code read failed: 502"]);
  });
});
