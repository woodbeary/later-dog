import { execFileSync } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEV_CODE_DRAIN_LEASE_MS, DEV_CODE_HAND_OVER_MS, devCodeWatcher, HANDS_OVER, holdNewTurns, homeActivity, letNewTurnsStart, unpackDevCode } from "../runtime/dev-code.mjs";
import { createHttpStore } from "../runtime/sync.mjs";

const WAIT = 5 * 60_000;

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

  it("does not start again the code it went back to when the pointer goes back to it", async () => {
    const good = bundle({ "cloud-home-start.js": "good" });
    const bad = bundle({ "cloud-home-start.js": "crashes" });
    let pointer = good.hash;
    const failed = new Set<string>();
    const switched: string[] = [];
    const watcher = devCodeWatcher({
      store: { devCode: async () => ({ hash: pointer }), devBundle: async (hash: string) => (hash === good.hash ? good : bad).bytes },
      base: image(), root: mkdtempSync(join(tmpdir(), "w-")), log: () => {},
      onCode: async (next: { hash: string }) => { switched.push(next.hash); },
      refuse: (hash: string) => failed.has(hash),
    });
    await watcher.first();
    pointer = bad.hash;
    expect(await watcher.tick()).toBe(true);
    failed.add(bad.hash);
    watcher.running(good.hash);
    expect(await watcher.tick()).toBe(false);
    pointer = good.hash;
    expect(await watcher.tick()).toBe(false);
    expect(switched).toEqual([bad.hash]);
  });

  function pushedHome(count: number, handOverMs = WAIT) {
    const pushes = Array.from({ length: count }, (_, i) => bundle({ "cloud-home-start.js": `code ${i + 1}` }));
    const state = { pointer: pushes[0]!.hash as string | null, when: undefined as "away" | "hand-over" | undefined, quiet: false, away: true, clock: 1_000, logs: [] as string[], switched: [] as string[], held: [] as string[], accept: true };
    const watcher = devCodeWatcher({
      store: { devCode: async () => state.pointer ? { hash: state.pointer, ...(state.when ? { when: state.when } : {}) } : null, devBundle: async (hash: string) => pushes.find((push) => push.hash === hash)!.bytes },
      base: image(), root: mkdtempSync(join(tmpdir(), "w-")), log: (line: string) => state.logs.push(line),
      onCode: async (next: { launcher: string }) => { state.switched.push(readFileSync(next.launcher, "utf8")); return state.accept; },
      activity: async () => ({ idle: state.quiet, away: state.away }),
      drain: async (ms: number) => { state.held.push(`hold ${ms}`); },
      undrain: async () => { state.held.push("release"); },
      now: () => state.clock,
      handOverMs,
    });
    return { pushes, state, watcher, short: (i: number) => pushes[i]!.hash.slice(0, 12) };
  }

  it("switches at once over running turns for code marked to hand over, and never waits for them", async () => {
    const { pushes, state, watcher } = pushedHome(2, DEV_CODE_HAND_OVER_MS);
    await watcher.first();
    state.pointer = pushes[1]!.hash;
    state.when = HANDS_OVER;
    expect(await watcher.tick()).toBe(true);
    expect(state.switched).toEqual(["code 2"]);
    expect(state.held).toEqual([]);
  });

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

  it("waits out a dog's running work for code marked no other way, holding nothing and cutting nothing however long it runs, then switches once no dog is working", async () => {
    const { pushes, state, watcher, short } = pushedHome(2);
    await watcher.first();
    state.pointer = pushes[1]!.hash;
    expect(await watcher.tick()).toBe(false);
    state.clock += WAIT * 12;
    expect(await watcher.tick()).toBe(false);
    expect(state.switched).toEqual([]);
    expect(state.held).toEqual([]);
    expect(state.logs).toEqual([`pushed server code ${short(1)} waits until no dog is working and never cuts work already running`]);
    expect(watcher.waiting()).toMatchObject({ hash: pushes[1]!.hash, draining: false });
    expect(watcher.waiting()).not.toHaveProperty("when");
    state.quiet = true;
    expect(await watcher.tick()).toBe(true);
    expect(state.switched).toEqual(["code 2"]);
    expect(state.held).toEqual([]);
  });

  it("holds new turns for code marked to hand over while running ones finish, renewing the hold, then switches once to the newest push", async () => {
    const { pushes, state, watcher, short } = pushedHome(3);
    await watcher.first();
    state.pointer = pushes[1]!.hash;
    state.when = HANDS_OVER;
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

  it("hands turns still running over to the new server once code marked to hand over has held them for the hand-over wait", async () => {
    const { pushes, state, watcher, short } = pushedHome(2);
    await watcher.first();
    state.pointer = pushes[1]!.hash;
    state.when = HANDS_OVER;
    expect(await watcher.tick()).toBe(false);
    state.clock += WAIT - 1;
    expect(await watcher.tick()).toBe(false);
    state.clock += 1;
    expect(await watcher.tick()).toBe(true);
    expect(state.switched).toEqual(["code 2"]);
    expect(state.logs.at(-1)).toBe(`pushed server code ${short(1)}: turns still running are handed over, and the new server picks them up again`);
  });

  it("takes a new rule for code that is already waiting, and counts the hand-over wait from then", async () => {
    const { pushes, state, watcher } = pushedHome(2);
    await watcher.first();
    state.pointer = pushes[1]!.hash;
    expect(await watcher.tick()).toBe(false);
    state.clock += WAIT * 6;
    expect(await watcher.tick()).toBe(false);
    expect(state.held).toEqual([]);
    state.when = HANDS_OVER;
    expect(await watcher.tick()).toBe(false);
    expect(state.held).toEqual([`hold ${DEV_CODE_DRAIN_LEASE_MS}`]);
    expect(watcher.waiting()).toMatchObject({ hash: pushes[1]!.hash, when: HANDS_OVER, since: state.clock });
    state.clock += WAIT - 1;
    expect(await watcher.tick()).toBe(false);
    expect(state.switched).toEqual([]);
    state.clock += 1;
    expect(await watcher.tick()).toBe(true);
    expect(state.switched).toEqual(["code 2"]);
  });

  it("goes back to waiting for no dog to work when a hand-over is taken off waiting code", async () => {
    const { pushes, state, watcher } = pushedHome(2);
    await watcher.first();
    state.pointer = pushes[1]!.hash;
    state.when = HANDS_OVER;
    expect(await watcher.tick()).toBe(false);
    state.when = undefined;
    state.clock += WAIT * 2;
    expect(await watcher.tick()).toBe(false);
    expect(watcher.waiting()).not.toHaveProperty("when");
    expect(state.switched).toEqual([]);
    state.quiet = true;
    expect(await watcher.tick()).toBe(true);
    expect(state.switched).toEqual(["code 2"]);
  });

  it("starts the hand-over wait afresh when code marked to hand over replaces code that waited for no dog to work", async () => {
    const { pushes, state, watcher } = pushedHome(3);
    await watcher.first();
    state.pointer = pushes[1]!.hash;
    expect(await watcher.tick()).toBe(false);
    state.clock += WAIT * 6;
    state.pointer = pushes[2]!.hash;
    state.when = HANDS_OVER;
    expect(await watcher.tick()).toBe(false);
    expect(state.held).toEqual([`hold ${DEV_CODE_DRAIN_LEASE_MS}`]);
    state.clock += WAIT - 1;
    expect(await watcher.tick()).toBe(false);
    expect(state.switched).toEqual([]);
    state.clock += 1;
    expect(await watcher.tick()).toBe(true);
    expect(state.switched).toEqual(["code 3"]);
  });

  it("lets turns held for code marked to hand over start when code marked no other way replaces it", async () => {
    const { pushes, state, watcher, short } = pushedHome(3);
    await watcher.first();
    state.pointer = pushes[1]!.hash;
    state.when = HANDS_OVER;
    expect(await watcher.tick()).toBe(false);
    state.pointer = pushes[2]!.hash;
    state.when = undefined;
    state.clock += WAIT * 2;
    expect(await watcher.tick()).toBe(false);
    expect(state.switched).toEqual([]);
    expect(state.held).toEqual([`hold ${DEV_CODE_DRAIN_LEASE_MS}`, "release"]);
    expect(state.logs.at(-1)).toBe(`pushed server code ${short(2)} waits until no dog is working and never cuts work already running, so held turns start`);
  });

  it("never cuts running turns before the hand-over wait, which is far shorter than the old 15 minutes of starting new turns", () => {
    expect(DEV_CODE_HAND_OVER_MS).toBe(0);
    expect(DEV_CODE_DRAIN_LEASE_MS).toBeGreaterThan(0);
  });

  it("counts a home that cannot answer as busy", async () => {
    const { pushes, state, watcher } = pushedHome(2);
    await watcher.first();
    state.pointer = pushes[1]!.hash;
    const failing = devCodeWatcher({
      store: { devCode: async () => ({ hash: state.pointer! }), devBundle: async (hash: string) => pushes.find((push) => push.hash === hash)!.bytes },
      base: image(), root: mkdtempSync(join(tmpdir(), "w-")), log: () => {}, onCode: async () => { state.switched.push("switched"); },
      activity: async () => { throw new Error("connect ECONNREFUSED 127.0.0.1:8799"); },
    });
    state.pointer = pushes[0]!.hash;
    await failing.first();
    state.pointer = pushes[1]!.hash;
    expect(await failing.tick()).toBe(false);
    expect(state.switched).toEqual([]);
  });

  it("waits while its person is around for code marked to wait for them, holding nothing, and switches once they are away", async () => {
    const { pushes, state, watcher, short } = pushedHome(2);
    await watcher.first();
    state.pointer = pushes[1]!.hash;
    state.when = "away";
    state.quiet = true;
    state.away = false;
    expect(await watcher.tick()).toBe(false);
    state.clock += WAIT * 12;
    expect(await watcher.tick()).toBe(false);
    expect(state.switched).toEqual([]);
    expect(state.held).toEqual([]);
    expect(state.logs).toEqual([`pushed server code ${short(1)} waits until its person has been away a while and no dog is working`]);
    expect(watcher.waiting()).toMatchObject({ hash: pushes[1]!.hash, when: "away", draining: false });
    state.away = true;
    expect(await watcher.tick()).toBe(true);
    expect(state.switched).toEqual(["code 2"]);
    expect(state.held).toEqual([]);
  });

  it("waits out a dog's running work once its person is away, never holding new turns or cutting it, however long it runs", async () => {
    const { pushes, state, watcher } = pushedHome(2);
    await watcher.first();
    state.pointer = pushes[1]!.hash;
    state.when = "away";
    expect(await watcher.tick()).toBe(false);
    state.clock += WAIT * 24;
    expect(await watcher.tick()).toBe(false);
    expect(state.switched).toEqual([]);
    expect(state.held).toEqual([]);
    state.quiet = true;
    expect(await watcher.tick()).toBe(true);
    expect(state.switched).toEqual(["code 2"]);
  });

  it("lets turns held for an earlier push start when a push that waits for its person replaces it", async () => {
    const { pushes, state, watcher, short } = pushedHome(3);
    await watcher.first();
    state.pointer = pushes[1]!.hash;
    state.when = HANDS_OVER;
    expect(await watcher.tick()).toBe(false);
    expect(state.held).toEqual([`hold ${DEV_CODE_DRAIN_LEASE_MS}`]);
    state.pointer = pushes[2]!.hash;
    state.when = "away";
    state.away = false;
    expect(await watcher.tick()).toBe(false);
    expect(state.held).toEqual([`hold ${DEV_CODE_DRAIN_LEASE_MS}`, "release"]);
    expect(state.logs.slice(-2)).toEqual([
      `pushed server code ${short(2)} replaces ${short(1)}, which had not switched yet`,
      `pushed server code ${short(2)} waits until its person has been away a while and no dog is working, so held turns start`,
    ]);
    state.clock += WAIT * 2;
    expect(await watcher.tick()).toBe(false);
    expect(state.switched).toEqual([]);
    state.away = true;
    state.quiet = true;
    expect(await watcher.tick()).toBe(true);
    expect(state.switched).toEqual(["code 3"]);
  });

  it("never switches code that waits for its person on an answer it cannot read", async () => {
    const { pushes, state } = pushedHome(2);
    const switched: string[] = [];
    const failing = devCodeWatcher({
      store: { devCode: async () => ({ hash: state.pointer!, when: "away" }), devBundle: async (hash: string) => pushes.find((push) => push.hash === hash)!.bytes },
      base: image(), root: mkdtempSync(join(tmpdir(), "w-")), log: () => {}, onCode: async () => { switched.push("switched"); },
      activity: async () => { throw new Error("connect ECONNREFUSED 127.0.0.1:8799"); },
      now: () => state.clock,
    });
    await failing.first();
    state.pointer = pushes[1]!.hash;
    expect(await failing.tick()).toBe(false);
    state.clock += WAIT * 12;
    expect(await failing.tick()).toBe(false);
    expect(switched).toEqual([]);
  });

  it("switches code not marked to wait for its person even while they are around, as each save pushed from Dev does", async () => {
    const { pushes, state, watcher } = pushedHome(2);
    await watcher.first();
    state.pointer = pushes[1]!.hash;
    state.quiet = true;
    state.away = false;
    expect(await watcher.tick()).toBe(true);
    expect(state.switched).toEqual(["code 2"]);
  });

  it("stops waiting for its person when a push not marked to wait replaces the waiting one", async () => {
    const { pushes, state, watcher, short } = pushedHome(3);
    await watcher.first();
    state.pointer = pushes[1]!.hash;
    state.when = "away";
    state.quiet = true;
    state.away = false;
    expect(await watcher.tick()).toBe(false);
    state.pointer = pushes[2]!.hash;
    state.when = undefined;
    expect(await watcher.tick()).toBe(true);
    expect(state.switched).toEqual(["code 3"]);
    expect(state.logs.at(-1)).toBe(`pushed server code ${short(2)} replaces ${short(1)}, which had not switched yet`);
  });

  it("reads how a pushed bundle switches from the pointer, and nothing else", async () => {
    const hash = "a".repeat(64);
    let pointer: unknown = { hash, label: "rel-1", when: "away" };
    const store = createHttpStore("https://state.invalid/home", "test-token", async () => new Response(JSON.stringify(pointer), { status: 200 }));
    expect(await store.devCode()).toEqual({ hash, label: "rel-1", when: "away" });
    pointer = { hash, when: "now" };
    expect(await store.devCode()).toEqual({ hash });
    pointer = { hash, label: "rel-2" };
    expect(await store.devCode()).toEqual({ hash, label: "rel-2" });
    pointer = { hash, label: "rel-3", when: "hand-over" };
    expect(await store.devCode()).toEqual({ hash, label: "rel-3", when: "hand-over" });
  });

  it("drops a waiting push and lets held turns start when the pointer goes back to the running code", async () => {
    const { pushes, state, watcher, short } = pushedHome(2);
    await watcher.first();
    state.pointer = pushes[1]!.hash;
    state.when = HANDS_OVER;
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
    state.when = HANDS_OVER;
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
    state.when = HANDS_OVER;
    state.accept = false;
    expect(await watcher.tick()).toBe(false);
    state.clock += WAIT;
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

  it("asks the server it runs whether any dog is working and whether its person is around, signed with the home's secret", async () => {
    const secret = "a-bootstrap-secret-long-enough-for-the-home-0123456789";
    let answer = { status: 200, body: { busy: true, nextAt: null, present: true } as unknown };
    const home = await homeAnswering(secret, () => answer);
    try {
      expect(await homeActivity({ secret, port: home.port })).toEqual({ idle: false, away: false });
      answer = { status: 200, body: { busy: false, nextAt: null, present: false } };
      expect(await homeActivity({ secret, port: home.port })).toEqual({ idle: true, away: true });
      answer = { status: 200, body: { busy: false, nextAt: null, present: true } };
      expect(await homeActivity({ secret, port: home.port })).toEqual({ idle: true, away: false });
      expect(await homeActivity({ secret: "someone-else", port: home.port })).toEqual({ idle: false, away: false });
      answer = { status: 200, body: { busy: false, nextAt: null } };
      expect(await homeActivity({ secret, port: home.port }), "a server from before it said whether its person is around").toEqual({ idle: true, away: false });
      answer = { status: 200, body: { busy: true, restartCuts: false, nextAt: null, present: false } };
      expect(await homeActivity({ secret, port: home.port }), "a server a dog left running on its computer holds no release").toEqual({ idle: true, away: true });
      answer = { status: 200, body: { busy: true, restartCuts: true, nextAt: null, present: false } };
      expect(await homeActivity({ secret, port: home.port })).toEqual({ idle: false, away: true });
      answer = { status: 503, body: { error: "busy" } };
      expect(await homeActivity({ secret, port: home.port })).toEqual({ idle: false, away: false });
      answer = { status: 200, body: "not activity" };
      expect(await homeActivity({ secret, port: home.port })).toEqual({ idle: false, away: false });
      answer = { status: 404, body: { error: "not found" } };
      expect(await homeActivity({ secret, port: home.port })).toEqual({ idle: true, away: false });
      expect(await homeActivity({ secret: undefined, port: home.port })).toEqual({ idle: true, away: true });
    } finally {
      await home.close();
    }
    await expect(homeActivity({ secret, port: home.port })).rejects.toThrow();
  });

  it("keeps running what it has when the store cannot be read", async () => {
    const logs: string[] = [];
    const store = { devCode: async () => { throw new Error("dev code read failed: 502"); }, devBundle: async () => new Uint8Array() };
    const watcher = devCodeWatcher({ store, base: image(), root: tmpdir(), log: (line: string) => logs.push(line), onCode: async () => {} });
    expect(await watcher.first()).toBeNull();
    expect(logs).toEqual(["pushed server code: dev code read failed: 502"]);
  });
});
