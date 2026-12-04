import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMountedFolderGate, MountedFolderStalled } from "./mounted-folder-gate.ts";

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
});

const never = () => new Promise<never>(() => {});

async function listen(server: Server): Promise<string> {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  return `http://127.0.0.1:${address.port}`;
}

describe("asking a mounted working folder before touching it", () => {
  it("answers no at once, without looking, for a folder the mount guard is cooling off", async () => {
    let probes = 0;
    const gate = createMountedFolderGate({ probe: async () => { probes += 1; }, active: () => true, unavailable: (path) => path.endsWith("/down") });
    const began = Date.now();
    await expect(gate.answers("/data/.laterdog/workspaces/down")).resolves.toBe(false);
    expect(Date.now() - began).toBeLessThan(50);
    expect(probes).toBe(0);
    await expect(gate.answers("/data/.laterdog/workspaces/up")).resolves.toBe(true);
  });

  it("glances, not waits, while a folder that stopped answering has not been seen back yet", async () => {
    let probes = 0;
    const gate = createMountedFolderGate({ probe: () => { probes += 1; return never(); }, answerMs: 5_000, glanceMs: 40, active: () => true, recovering: (path) => path.endsWith("/flaky") ? never() : null });
    const began = Date.now();
    await expect(gate.answers("/data/.laterdog/workspaces/flaky")).resolves.toBe(false);
    expect(Date.now() - began).toBeLessThan(1_000);
    expect(probes).toBe(0);
  });

  it("goes on to its usual look once the folder's check back answers within the glance", async () => {
    const gate = createMountedFolderGate({ probe: async () => ({}), active: () => true, recovering: () => Promise.resolve(true) });
    await expect(gate.answers("/data/.laterdog/workspaces/back")).resolves.toBe(true);
    const refused = createMountedFolderGate({ probe: async () => ({}), active: () => true, recovering: () => Promise.resolve(false) });
    await expect(refused.answers("/data/.laterdog/workspaces/still-down")).resolves.toBe(false);
  });

  it("glances at a brand-new dog's folder that is still being written, without calling it stalled for the next turn", async () => {
    let answer: () => void = () => {};
    const gate = createMountedFolderGate({ probe: () => new Promise<void>((resolve) => { answer = resolve; }), answerMs: 5_000, glanceMs: 40, active: () => true });
    const began = Date.now();
    await expect(gate.glance("/data/.laterdog/workspaces/new")).resolves.toBe(false);
    expect(Date.now() - began).toBeLessThan(1_000);
    expect(gate.stalledPaths()).toEqual([]);
    answer();
    await expect(gate.answers("/data/.laterdog/workspaces/new")).resolves.toBe(true);
  });

  it("lets a folder that answers through at once", async () => {
    const gate = createMountedFolderGate({ probe: async () => ({}), active: () => true });
    await expect(gate.require("/data/.laterdog/workspaces/a")).resolves.toBeUndefined();
  });

  it("refuses a folder that answers with an error only by passing it on, since the error comes back at once", async () => {
    const gate = createMountedFolderGate({ probe: async () => { throw Object.assign(new Error("io"), { code: "EIO" }); }, active: () => true });
    await expect(gate.answers("/data/.laterdog/workspaces/a")).resolves.toBe(true);
  });

  it("gives up on a stalled folder after its wait, then refuses it at once while the first look is still stuck", async () => {
    let probes = 0;
    let clock = 0;
    const gate = createMountedFolderGate({ probe: () => { probes += 1; return never(); }, answerMs: 30, recheckMs: 1_000, now: () => clock, active: () => true });
    const started = Date.now();
    await expect(gate.require("/data/.laterdog/workspaces/stuck")).rejects.toBeInstanceOf(MountedFolderStalled);
    expect(Date.now() - started).toBeLessThan(1_000);
    clock = 10;
    const again = Date.now();
    await expect(gate.answers("/data/.laterdog/workspaces/stuck")).resolves.toBe(false);
    expect(Date.now() - again).toBeLessThan(25);
    expect(probes).toBe(1);
    expect((await gate.answers("/data/.laterdog/workspaces/other").catch(() => "x"))).toBe(false);
    expect(probes).toBe(2);
  });

  it("names the stall with an error code the memory routes report as a temporarily unavailable folder", () => {
    expect(new MountedFolderStalled("/x").code).toBe("ETIMEDOUT");
  });

  it("keeps health answering while a request for a stalled dog's folder waits and then fails", async () => {
    const gate = createMountedFolderGate({ probe: never, answerMs: 300, active: () => true });
    const url = await listen(createServer(async (request, response) => {
      if (request.url === "/api/health") return void response.end("ok");
      try {
        await gate.require("/data/.laterdog/workspaces/stalled");
        response.end("read");
      } catch (error) {
        response.writeHead(503).end((error as MountedFolderStalled).code);
      }
    }));
    const memory = fetch(`${url}/api/bots/stalled/memory`);
    const healthStarted = Date.now();
    const health = await fetch(`${url}/api/health`);
    expect(health.status).toBe(200);
    expect(Date.now() - healthStarted).toBeLessThan(200);
    const reply = await memory;
    expect(reply.status).toBe(503);
    expect(await reply.text()).toBe("ETIMEDOUT");
  });

  it("does nothing outside a home with mounted working folders", async () => {
    const gate = createMountedFolderGate({ probe: never, answerMs: 10, active: () => false });
    await expect(gate.answers("/data/.laterdog/workspaces/a")).resolves.toBe(true);
  });
});

describe("waiting for a waking computer's folder at the start of a turn", () => {
  it("waits past the short answer time for a folder that answers once its computer wakes, and says it is waiting", async () => {
    let answer!: () => void;
    let awake = false;
    const gate = createMountedFolderGate({ probe: () => awake ? Promise.resolve() : new Promise<void>((resolve) => { answer = () => { awake = true; resolve(); }; }), answerMs: 20, active: () => true });
    const waits: unknown[] = [];
    const waiting = gate.wait("/data/.laterdog/workspaces/waking", 5_000, (wait) => waits.push(wait));
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(waits).toEqual([{ waiting: true }]);
    answer();
    await expect(waiting).resolves.toBeUndefined();
    expect(waits).toEqual([{ waiting: true }, { waiting: false, opened: true, waitedMs: expect.any(Number) }]);
    await expect(gate.answers("/data/.laterdog/workspaces/waking")).resolves.toBe(true);
  });

  it("gives up only after the wake budget, and a folder that answers at once never shows a wait", async () => {
    const stuck = createMountedFolderGate({ probe: () => never(), answerMs: 10, active: () => true });
    const waits: unknown[] = [];
    await expect(stuck.wait("/data/.laterdog/workspaces/stuck", 60, (wait) => waits.push(wait))).rejects.toBeInstanceOf(MountedFolderStalled);
    expect(waits).toEqual([{ waiting: true }, { waiting: false, opened: false, waitedMs: expect.any(Number) }]);
    const quick = createMountedFolderGate({ probe: async () => ({}), answerMs: 50, active: () => true });
    const none: unknown[] = [];
    await quick.wait("/data/.laterdog/workspaces/awake", 1_000, (wait) => none.push(wait));
    expect(none).toEqual([]);
  });
});

describe("looking at the dog's folder while the turn restores its saved logs", () => {
  const PROBE_MS = 1_200;
  const SAVED_LOGS_MS = 4_500;
  const slowProbe = (counter: { probes: number }) => () => { counter.probes += 1; return new Promise<void>((resolve) => setTimeout(resolve, PROBE_MS)); };

  it("answers the folders step at once when the look started with the turn has already answered", async () => {
    vi.useFakeTimers();
    try {
      const counter = { probes: 0 };
      const gate = createMountedFolderGate({ probe: slowProbe(counter), active: () => true });
      const folder = "/data/.laterdog/workspaces/lab";
      gate.warm(folder);
      await vi.advanceTimersByTimeAsync(SAVED_LOGS_MS);
      const began = Date.now();
      await expect(gate.answers(folder)).resolves.toBe(true);
      await gate.wait(folder, 30_000);
      expect(Date.now() - began).toBe(0);
      expect(counter.probes).toBe(1);
    } finally { vi.useRealTimers(); }
  });

  it("waits only for the rest of a look that is still running, and looks again once an answer is ten seconds old", async () => {
    vi.useFakeTimers();
    try {
      const counter = { probes: 0 };
      const gate = createMountedFolderGate({ probe: slowProbe(counter), active: () => true });
      const folder = "/data/.laterdog/workspaces/lab";
      gate.warm(folder);
      await vi.advanceTimersByTimeAsync(700);
      const began = Date.now();
      const answer = gate.answers(folder);
      await vi.advanceTimersByTimeAsync(PROBE_MS - 700);
      await expect(answer).resolves.toBe(true);
      expect(Date.now() - began).toBe(PROBE_MS - 700);
      await vi.advanceTimersByTimeAsync(10_000);
      const again = gate.answers(folder);
      await vi.advanceTimersByTimeAsync(PROBE_MS);
      await expect(again).resolves.toBe(true);
      expect(counter.probes).toBe(2);
    } finally { vi.useRealTimers(); }
  });

  it("never answers yes from an earlier look for a folder the mount guard is cooling off", async () => {
    let down = false;
    const gate = createMountedFolderGate({ probe: async () => {}, active: () => true, unavailable: () => down });
    const folder = "/data/.laterdog/workspaces/lab";
    await expect(gate.answers(folder)).resolves.toBe(true);
    down = true;
    await expect(gate.answers(folder)).resolves.toBe(false);
  });
});
