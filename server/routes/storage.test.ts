import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import type { HomeSpaceState } from "../../shared/home-space.ts";
import { createStorageRoutes, oneAtATime, type StorageRouteDeps } from "./storage.ts";
import { PASS, type RouteContext } from "./table.ts";

const owner = { kind: "session", via: "bearer", scopes: ["admin", "client"], session: {} } as unknown as RouteContext["auth"];
const guest = { kind: "session", via: "bearer", scopes: ["client"], session: {} } as unknown as RouteContext["auth"];
const dogTools = { kind: "session", via: "bearer", scopes: ["admin", "client"], session: {}, localTools: true } as unknown as RouteContext["auth"];

function ctx(method: string, path: string, sent: unknown[], auth: RouteContext["auth"] = owner): RouteContext {
  return {
    req: {} as IncomingMessage, res: {} as ServerResponse, url: new URL(`http://x${path}`), path, method, auth,
    json: ((_res: unknown, status: number, body: unknown) => { sent.push([status, body]); }) as RouteContext["json"],
    readBody: async () => ({}),
  } as RouteContext;
}

const tight = { level: "tight", allowanceLeft: 1_000 } as HomeSpaceState;

function routes(overrides: Partial<StorageRouteDeps> = {}) {
  return createStorageRoutes({ storage: () => ({ low: true }), space: () => tight, clean: () => ({ freedBytes: 5 }), measure: () => false, ...overrides });
}

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return { opened, open };
}

describe("the storage routes", () => {
  it("report the home's storage with its space and whether a cleanup is running", async () => {
    const sent: unknown[] = [];
    await routes()(ctx("GET", "/api/storage", sent));
    await routes()(ctx("GET", "/api/storage/space", sent));
    expect(sent).toEqual([[200, { low: true, space: tight, cleaning: false }], [200, { space: tight, cleaning: false }]]);
  });

  it("give the space reading to the owner only, not to a guest or a dog's own calls", async () => {
    const sent: unknown[] = [];
    await routes()(ctx("GET", "/api/storage/space", sent, guest));
    await routes()(ctx("GET", "/api/storage", sent, dogTools));
    expect(sent).toEqual([[200, { space: null, cleaning: false }], [200, { low: true, space: null, cleaning: false }]]);
  });

  it("say there is no space reading on a computer that is not a Cloud home", async () => {
    const sent: unknown[] = [];
    await routes({ space: () => null })(ctx("GET", "/api/storage/space", sent));
    expect(sent).toEqual([[200, { space: null, cleaning: false }]]);
  });

  it("run upkeep on request and answer with what it freed and the storage after", async () => {
    let cleaned = 0;
    const route = routes({ clean: () => { cleaned++; return { freedBytes: 5 }; } });
    const sent: unknown[] = [];
    await route(ctx("POST", "/api/storage/clean", sent));
    expect(sent).toEqual([[200, { run: { freedBytes: 5 }, running: false, storage: { low: true, space: tight, cleaning: false } }]]);
    expect(cleaned).toBe(1);
    expect(await route(ctx("GET", "/api/other", sent))).toBe(PASS);
  });

  it("run upkeep once at a time: a second request while one runs joins it instead of starting another", async () => {
    const release = gate();
    let cleaned = 0;
    const route = routes({ clean: async () => { cleaned++; await release.opened; return { freedBytes: 7 }; } });
    const sent: unknown[] = [];
    const first = route(ctx("POST", "/api/storage/clean", sent));
    const second = route(ctx("POST", "/api/storage/clean", sent));
    await Promise.resolve();
    await route(ctx("GET", "/api/storage/space", sent));
    expect(sent).toEqual([[200, { space: tight, cleaning: true }]]);
    release.open();
    await Promise.all([first, second]);
    expect(cleaned).toBe(1);
    expect(sent.slice(1)).toEqual([
      [200, { run: { freedBytes: 7 }, running: false, storage: { low: true, space: tight, cleaning: false } }],
      [200, { run: { freedBytes: 7 }, running: false, storage: { low: true, space: tight, cleaning: false } }],
    ]);
    await route(ctx("POST", "/api/storage/clean", sent));
    expect(cleaned).toBe(2);
  });

  it("answer before a long upkeep ends, say it is still running, and keep it the only one", async () => {
    const release = gate();
    let cleaned = 0;
    const route = routes({ clean: async () => { cleaned++; await release.opened; return { freedBytes: 9 }; }, answerWithinMs: 5 });
    const sent: unknown[] = [];
    await route(ctx("POST", "/api/storage/clean", sent));
    expect(sent).toEqual([[200, { run: null, running: true, storage: { low: true, space: tight, cleaning: true } }]]);
    await route(ctx("POST", "/api/storage/clean", sent));
    expect(cleaned).toBe(1);
    release.open();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await route(ctx("GET", "/api/storage/space", sent));
    expect(sent.at(-1)).toEqual([200, { space: tight, cleaning: false }]);
  });

  it("answer a failed upkeep with a plain message and let the next request run again", async () => {
    let calls = 0;
    const route = routes({ clean: () => { calls++; if (calls === 1) throw new Error("the archive is unreachable"); return { freedBytes: 1 }; } });
    const sent: unknown[] = [];
    await route(ctx("POST", "/api/storage/clean", sent));
    await route(ctx("POST", "/api/storage/clean", sent));
    expect(sent[0]).toEqual([500, { error: "Freeing space didn't finish: the archive is unreachable" }]);
    expect(sent[1]).toMatchObject([200, { run: { freedBytes: 1 }, running: false }]);
  });

  it("start a measurement and answer at once with whether one started", async () => {
    let going = false;
    const route = routes({ measure: () => (going ? false : (going = true)) });
    const sent: unknown[] = [];
    await route(ctx("POST", "/api/storage/measure", sent));
    await route(ctx("POST", "/api/storage/measure", sent));
    expect(sent).toEqual([[200, { started: true }], [200, { started: false }]]);
    expect(await route(ctx("GET", "/api/storage/measure", sent))).toBe(PASS);
  });
});

describe("one at a time", () => {
  it("shares the running work and starts fresh once it settles", async () => {
    let runs = 0;
    const work = oneAtATime(async () => ++runs);
    const [first, second] = await Promise.all([work.run(), work.run()]);
    expect([first, second, work.running()]).toEqual([1, 1, false]);
    expect(await work.run()).toBe(2);
  });
});
