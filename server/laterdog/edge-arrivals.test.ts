import { afterEach, describe, expect, it, vi } from "vitest";
import { ADMISSION_ROUTE, CONFIGURE_RETRY_MS, EdgeArrivals, type Arrival } from "./edge-arrivals.ts";

function coordinator(arrivals: Arrival[]) {
  const calls: Array<Record<string, unknown>> = [];
  const fetch = (async (url: string, init: RequestInit) => {
    expect(url).toBe(`https://home${ADMISSION_ROUTE}`);
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    calls.push(body);
    if (body.op === "take") return Response.json({ ok: true, arrivals: arrivals.splice(0) });
    return Response.json({ ok: true });
  }) as typeof globalThis.fetch;
  return { calls, fetch };
}

const arrival = (id: string, chat = "c1"): Arrival => ({ id, dog: "d1", chat, session: "s1", body: { text: id, threadId: chat, sendId: id }, at: 1 });

function answering(status: () => number) {
  const calls: number[] = [];
  const fetch = (async () => {
    calls.push(Date.now());
    const code = status();
    return { ok: code === 200, status: code, json: async () => (code === 200 ? { ok: true, arrivals: [] } : { error: "no" }) };
  }) as unknown as typeof globalThis.fetch;
  const edge = new EdgeArrivals({
    origin: "https://home", home: "hfeed", bootstrapSecret: "s", fetch,
    sessions: () => [], dogs: () => [],
    deliver: async () => ({ status: 202, body: {} }), undelivered: () => {},
  });
  return { calls, edge };
}

describe("edge arrivals", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("leaves a home whose front door refuses it quiet long enough to sleep, and tries again at once after a change", async () => {
    vi.useFakeTimers();
    const { calls, edge } = answering(() => 403);
    edge.refresh();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(calls.length).toBeLessThan(15);
    expect(calls.at(-1)! - calls.at(-2)!).toBeGreaterThan(2 * 60_000);
    const before = calls.length;
    edge.refresh();
    await vi.advanceTimersByTimeAsync(200);
    expect(calls.length).toBe(before + 1);
  });

  it("keeps trying every few seconds while the front door is only unwell, and stops retrying once it answers", async () => {
    vi.useFakeTimers();
    let status = 503;
    const { calls, edge } = answering(() => status);
    edge.refresh();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls.length).toBeLessThan(20);
    expect(calls.at(-1)! - calls.at(-2)!).toBe(CONFIGURE_RETRY_MS);
    status = 200;
    await vi.advanceTimersByTimeAsync(CONFIGURE_RETRY_MS);
    const answered = calls.length;
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(calls.length).toBe(answered);
  });

  it("delivers each arrival in order, confirms delivered and refused ones, and keeps failed ones for another try", async () => {
    const fake = coordinator([arrival("a"), arrival("b"), arrival("c")]);
    const delivered: string[] = [];
    const refused: string[] = [];
    const edge = new EdgeArrivals({
      origin: "https://home", home: "hfeed", bootstrapSecret: "s", fetch: fake.fetch,
      sessions: () => [], dogs: () => ["d1"], log: () => {},
      deliver: async (item) => {
        if (item.id === "c") throw new Error("home busy");
        delivered.push(item.id);
        return item.id === "b" ? { status: 409, body: { error: "the dog switched tasks" } } : { status: 202, body: {} };
      },
      undelivered: (item, why) => refused.push(`${item.id}: ${why}`),
    });
    expect(await edge.pollOnce()).toBe(3);
    expect(delivered).toEqual(["a", "b"]);
    expect(refused).toEqual(["b: the dog switched tasks"]);
    expect(fake.calls.at(-1)).toEqual({ op: "done", ids: ["a", "b"] });
    expect(edge.state).toMatchObject({ taken: 3, delivered: 1, refused: 1, failures: 1 });
  });

  it("delivers different chats' arrivals side by side but keeps each chat in order, stopping a chat at its first failure", async () => {
    const many = Array.from({ length: 20 }, (_, n) => arrival(`m${n}`, `chat-${n}`));
    const fake = coordinator([arrival("a1", "ordered"), arrival("a2", "ordered"), arrival("a3", "ordered"), ...many]);
    const delivered: string[] = [];
    const edge = new EdgeArrivals({
      origin: "https://home", home: "hfeed", bootstrapSecret: "s", fetch: fake.fetch,
      sessions: () => [], dogs: () => ["d1"], log: () => {}, undelivered: () => {},
      deliver: async (item) => {
        await new Promise((resolve) => setTimeout(resolve, 100));
        if (item.id === "a2") throw new Error("home busy");
        delivered.push(item.id);
        return { status: 202, body: {} };
      },
    });
    const began = Date.now();
    expect(await edge.pollOnce()).toBe(23);
    expect(Date.now() - began).toBeLessThan(800);
    expect(delivered.filter((id) => id.startsWith("a"))).toEqual(["a1"]);
    expect(delivered.filter((id) => id.startsWith("m")).sort()).toEqual(many.map((item) => item.id).sort());
    const confirmed = fake.calls.at(-1)?.ids as string[];
    expect(confirmed).toContain("a1");
    expect(confirmed).not.toContain("a2");
    expect(confirmed).not.toContain("a3");
  });

  it("sends the owner sessions only while some dog is on the edge", async () => {
    const fake = coordinator([]);
    let dogs = ["*"];
    const edge = new EdgeArrivals({
      origin: "https://home", home: "hfeed", bootstrapSecret: "s", fetch: fake.fetch,
      sessions: () => [{ hash: "a".repeat(64), id: "s1", scopes: ["admin"], expiresAt: 9 }], dogs: () => dogs,
      deliver: async () => ({ status: 202, body: {} }), undelivered: () => {},
    });
    await edge.configure();
    edge.stop();
    dogs = [];
    await edge.configure();
    expect(fake.calls.filter((call) => call.op === "configure")).toEqual([
      { op: "configure", config: { dogs: ["*"], sessions: [{ hash: "a".repeat(64), id: "s1", scopes: ["admin"], expiresAt: 9 }] } },
      { op: "configure", config: { dogs: [], sessions: [] } },
    ]);
  });
});
