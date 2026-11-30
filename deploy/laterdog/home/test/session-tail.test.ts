import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(readonly ctx: unknown, readonly env: unknown) {}
  },
  WorkerEntrypoint: class {
    constructor(readonly ctx: unknown, readonly env: unknown) {}
  },
}));

const { sessionTail, SESSION_PART_MAX_BYTES, SESSION_READ_GENERATION } = await import("../src/session-tail.ts");
const { coordinate, SESSION_ROUTE } = await import("../src/coordinator.ts");
const { CAPABILITY_CLAIMS_HEADER } = await import("../src/edge-routes.ts");
type Claims = import("../../../../shared/signed-capability.ts").SignedCapabilityClaims;

const HOME = "h0123456789abcdef01234567";
const NAME = "0b5e7a0c-1d2e-4f3a-9b8c-7d6e5f4a3b2c.jsonl";
const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const text = (value: string) => new TextEncoder().encode(value);

function sql(database = new DatabaseSync(":memory:")) {
  return {
    exec: (query: string, ...bindings: unknown[]) => {
      const rows = database.prepare(query).all(...(bindings as never[])) as Record<string, unknown>[];
      return { toArray: () => rows };
    },
  };
}

function appendAll(store: ReturnType<typeof sessionTail>, whole: Uint8Array, from: number) {
  return store.appendSession({ name: NAME, from, bytes: whole.subarray(from), prefixHash: from ? hash(whole.subarray(0, from)) : null, size: whole.byteLength, hash: hash(whole) });
}

describe("a chat's session tail kept with the chat object", () => {
  it("appends each new tail only onto the exact bytes it already holds and reads any range back", async () => {
    const store = sessionTail(sql());
    const one = text('{"turn":1}\n');
    const two = text('{"turn":1}\n{"turn":2}\n');
    expect(await appendAll(store, one, 0)).toMatchObject({ ok: true, head: { size: one.byteLength, hash: hash(one) } });
    expect(await appendAll(store, two, one.byteLength)).toMatchObject({ ok: true, head: { size: two.byteLength, hash: hash(two) } });
    expect(await store.readSession(NAME, 0, 1_000)).toEqual(two);
    expect(new TextDecoder().decode((await store.readSession(NAME, one.byteLength, 1_000))!)).toBe('{"turn":2}\n');
    const forked = text('{"turn":1}\n{"turn":9}\n{"turn":10}\n');
    expect(await store.appendSession({ name: NAME, from: two.byteLength, bytes: forked.subarray(two.byteLength), prefixHash: hash(forked.subarray(0, two.byteLength)), size: forked.byteLength, hash: hash(forked) }))
      .toMatchObject({ ok: false, why: "stale" });
    expect(await appendAll(store, forked, 0)).toMatchObject({ ok: true });
    expect(await store.readSession(NAME, 0, 1_000)).toEqual(forked);
  });

  it("refuses parts that are too big, misnamed or do not add up, and reads nothing it does not hold", async () => {
    const store = sessionTail(sql());
    const big = new Uint8Array(SESSION_PART_MAX_BYTES + 1);
    expect(await store.appendSession({ name: NAME, from: 0, bytes: big, prefixHash: null, size: big.byteLength, hash: hash(big) })).toMatchObject({ ok: false, why: "bad_part" });
    expect(await store.appendSession({ name: "../x.jsonl", from: 0, bytes: text("x"), prefixHash: null, size: 1, hash: hash(text("x")) })).toMatchObject({ ok: false, why: "bad_part" });
    expect(await store.appendSession({ name: NAME, from: 0, bytes: text("x"), prefixHash: null, size: 2, hash: hash(text("x")) })).toMatchObject({ ok: false, why: "bad_part" });
    expect(await store.readSession(NAME, 0, 10)).toBeNull();
  });

  it("serves the tail to a session pass for its own chat only, and takes writes only from the home's turn pass", async () => {
    const chats = new Map<string, ReturnType<typeof sessionTail>>();
    const queues = {
      dog: () => { throw new Error("not used"); },
      chat: (home: string, chat: string) => (chats.get(`${home}/${chat}`) ?? chats.set(`${home}/${chat}`, sessionTail(sql())).get(`${home}/${chat}`)!) as never,
    };
    const call = (pass: "read" | "write", chat: string, init: RequestInit & { query?: string } = {}) => {
      const claims: Claims = { home: HOME, dog: "bot-1", chat, generation: pass === "read" ? SESSION_READ_GENERATION : "session-tail", kind: "turns", issuedAt: 1, expiresAt: Date.now() + 60_000 };
      return coordinate(new Request(`https://home${SESSION_ROUTE}${init.query ?? ""}`, { ...init, headers: { [CAPABILITY_CLAIMS_HEADER]: JSON.stringify(claims), "content-type": "application/json" } }), (() => ({})) as never, undefined, queues as never);
    };
    const whole = text('{"turn":1}\n');
    const append = { op: "append", name: NAME, from: 0, data: Buffer.from(whole).toString("base64"), prefixHash: null, size: whole.byteLength, hash: hash(whole) };
    expect((await call("read", "t1", { method: "POST", body: JSON.stringify(append) })).status).toBe(403);
    expect((await call("write", "t1", { method: "POST", body: JSON.stringify(append) })).status).toBe(200);
    const read = await call("read", "t1", { query: `?name=${NAME}&from=0` });
    expect(read.status).toBe(200);
    expect(read.headers.get("x-session-hash")).toBe(hash(whole));
    expect(new Uint8Array(await read.arrayBuffer())).toEqual(whole);
    expect((await call("read", "t2", { query: `?name=${NAME}&from=0` })).status).toBe(404);
    for (const path of ["queue", "history", "turns", "ping", "admission", "routines", "inbox"]) {
      const elsewhere = await coordinate(new Request(`https://home/api/internal/coordinator/${path}`, { method: "POST", body: JSON.stringify({ op: "take", action: "open" }), headers: { [CAPABILITY_CLAIMS_HEADER]: JSON.stringify({ home: HOME, dog: "bot-1", chat: "t1", generation: SESSION_READ_GENERATION, kind: "turns", issuedAt: 1, expiresAt: Date.now() + 60_000 }) } }), (() => ({ openTurn: async () => true })) as never, undefined, queues as never, undefined, () => ({ take: async () => [] }) as never);
      expect([path, elsewhere.status]).toEqual([path, 403]);
    }
  });
});
