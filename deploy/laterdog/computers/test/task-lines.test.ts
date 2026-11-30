import { afterEach, describe, expect, it, vi } from "vitest";
import { chooseLine } from "../src/task-lines";
import { OWNER_KEY, type World, apiRequest, body, siteverify, startTrial, trialKey, world } from "./fakes";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(
      readonly ctx: unknown,
      readonly env: unknown,
    ) {}
  },
  WorkerEntrypoint: class {
    constructor(
      readonly ctx: unknown,
      readonly env: unknown,
    ) {}
  },
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const GATE = { "laterdog-line": "gate" };

async function take(w: World, input: Record<string, unknown>, headers: Record<string, string> = {}) {
  const response = await w.fetch(apiRequest("POST", "/v1/task-line/tickets", OWNER_KEY, { body: input, headers }));
  return { status: response.status, ticket: (await body(response)).ticket };
}

async function lineOf(w: World, headers: Record<string, string> = {}) {
  return (await body(await w.fetch(apiRequest("GET", "/v1/task-line", OWNER_KEY, { headers })))).line;
}

describe("named task lines", () => {
  it("keeps gate machines on their own line, with their own cap, away from the home's", async () => {
    const w = await world();
    expect((await w.fetch(apiRequest("PUT", "/v1/task-line/settings", OWNER_KEY, { body: { cap: 1 } }))).status).toBe(200);
    const home = await take(w, { key: "home:t1", thread: "t1", size: "large", class: "person" });
    expect(home.ticket.state).toBe("admitted");

    const gate = [];
    for (const part of [1, 2, 3]) gate.push((await take(w, { key: `gate:run1:${part}`, thread: `gate:run1:${part}`, size: "large", class: "task" }, GATE)).ticket);
    expect(gate.map((ticket) => ticket.state)).toEqual(["admitted", "admitted", "admitted"]);
    expect(new Set([home.ticket.machine.id, ...gate.map((ticket) => ticket.machine.id)]).size).toBe(4);

    const homeLine = await lineOf(w);
    const gateLine = await lineOf(w, GATE);
    expect(homeLine.settings.cap).toBe(1);
    expect(homeLine.running).toHaveLength(1);
    expect(gateLine.settings.cap).toBe(20);
    expect(gateLine.running).toHaveLength(3);

    expect((await w.fetch(apiRequest("GET", `/v1/task-line/tickets/${gate[0].id}`, OWNER_KEY))).status).toBe(404);
    expect((await body(await w.fetch(apiRequest("GET", `/v1/task-line/tickets/${gate[0].id}`, OWNER_KEY, { headers: GATE })))).ticket.state).toBe("admitted");
  });

  it("refuses a line it does not know and free-trial keys on the gate line", async () => {
    const w = await world();
    const unknown = await w.fetch(apiRequest("GET", "/v1/task-line", OWNER_KEY, { headers: { "laterdog-line": "other" } }));
    expect(unknown.status).toBe(400);
    expect((await body(unknown)).error.code).toBe("invalid_line");
    siteverify();
    const key = trialKey("g");
    await startTrial(w, key);
    expect((await w.fetch(apiRequest("GET", "/v1/task-line", key, { headers: GATE }))).status).toBe(403);
  });

  it("names the line's home from the caller's own home", () => {
    expect(chooseLine("registry", null)).toEqual({ ok: true, home: "registry" });
    expect(chooseLine("registry", " ")).toEqual({ ok: true, home: "registry" });
    expect(chooseLine("registry", "gate")).toEqual({ ok: true, home: "registry:gate" });
    expect(chooseLine("registry", "registry")).toMatchObject({ ok: false, refusal: { status: 400 } });
  });
});
