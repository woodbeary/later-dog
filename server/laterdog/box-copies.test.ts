import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { LAST_SHOWN_MS, copiesIn, copyIn, createBoxCopies, wentBackIn, type WentBack } from "./box-copies.ts";

const BOX = { api: "https://computers.test/v1", key: "test-key" };
const DAY = { kind: "day" as const, name: "2026-12-17" };

interface Call { url: string; method: string; body: unknown; key: string | null }

function service(answers: { copies?: unknown; went?: () => Promise<unknown> | unknown; listStatus?: number }) {
  const calls: Call[] = [];
  const send = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : undefined, key: new Headers(init?.headers).get("authorization") });
    if (url.endsWith("/copies")) return new Response(JSON.stringify(answers.copies ?? { copies: [] }), { status: answers.listStatus ?? 200 });
    return new Response(`   ${JSON.stringify(await answers.went?.())}`, { status: 200 });
  }) as typeof fetch;
  return { calls, send };
}

describe("a dog's saved copies, asked for from the app", () => {
  it("reads a copy's name only in the two shapes the box writes", () => {
    expect(copyIn(DAY)).toEqual(DAY);
    expect(copyIn({ kind: "before", name: "2026-12-19T18:09:29.005Z" })).toEqual({ kind: "before", name: "2026-12-19T18:09:29.005Z" });
    for (const bad of [{ kind: "day", name: "../other" }, { kind: "before", name: "2026-12-17" }, { kind: "latest", name: "2026-12-17" }, "2026-12-17", null]) expect(copyIn(bad)).toBeNull();
    expect(copiesIn({ copies: [{ ...DAY, savedAt: "2026-12-17T20:47:56.921Z", bytes: 9 }, { kind: "day", name: "nope", savedAt: "x", bytes: 1 }, { ...DAY, bytes: 9 }] })).toEqual([{ ...DAY, savedAt: "2026-12-17T20:47:56.921Z", bytes: 9 }]);
    expect(copiesIn("nothing")).toEqual([]);
  });

  it("reads the box's answer and takes an answer it cannot read for no answer", () => {
    expect(wentBackIn({ went: { went: true, copy: DAY, savedAt: "2026-12-17T20:47:56.921Z", before: "2026-12-19T18:09:29.005Z", more: 1 } })).toEqual({ went: true, copy: DAY, savedAt: "2026-12-17T20:47:56.921Z", before: "2026-12-19T18:09:29.005Z" });
    expect(wentBackIn({ went: { went: false, why: "changed", stopped: true } })).toEqual({ went: false, why: "changed", stopped: true });
    expect(wentBackIn({ went: { went: "at next use", copy: DAY, savedAt: "2026-12-17T20:47:56.921Z" } })).toEqual({ went: "at next use", copy: DAY, savedAt: "2026-12-17T20:47:56.921Z" });
    for (const bad of [{ went: { went: true } }, { went: { went: false } }, { error: { code: "go_back_failed" } }, null]) expect(wentBackIn(bad)).toBeNull();
  });

  it("lists nothing, and asks no service, for a dog that is not on the shared computer", async () => {
    const { calls, send } = service({});
    const copies = createBoxCopies({ onBox: () => false, working: () => false, box: () => BOX, send });
    expect(await copies.list("dog-1")).toEqual({ status: 200, body: { copies: [], going: null, last: null } });
    expect(copies.goBack("dog-1", { copy: DAY })).toMatchObject({ status: 409, body: { code: "none" } });
    expect(calls).toEqual([]);
  });

  it("lists a dog's copies with the service key and says when they cannot be read", async () => {
    const listed = service({ copies: { copies: [{ ...DAY, savedAt: "2026-12-17T20:47:56.921Z", bytes: 1109275306 }] } });
    const copies = createBoxCopies({ onBox: () => true, working: () => false, box: () => BOX, send: listed.send });
    expect(await copies.list("dog-1")).toEqual({ status: 200, body: { copies: [{ ...DAY, savedAt: "2026-12-17T20:47:56.921Z", bytes: 1109275306 }], going: null, last: null } });
    expect(listed.calls).toEqual([{ url: "https://computers.test/v1/box/desktops/dog-1/copies", method: "GET", body: undefined, key: "Bearer test-key" }]);
    const broken = service({ listStatus: 503 });
    expect(await createBoxCopies({ onBox: () => true, working: () => false, box: () => BOX, send: broken.send }).list("dog-1")).toEqual({ status: 502, body: { error: "The saved copies could not be read." } });
  });

  it("starts one return at a time, answers at once, and shows the outcome for ten minutes", async () => {
    let finish: (value: unknown) => void = () => {};
    let clock = 1_000;
    const told: Array<[string, WentBack]> = [];
    const { calls, send } = service({ went: () => new Promise((resolve) => { finish = resolve; }) });
    const copies = createBoxCopies({ onBox: () => true, working: () => false, box: () => BOX, send, now: () => clock, wentBack: (dog, went) => told.push([dog, went]) });
    expect(copies.goBack("dog-1", { copy: { kind: "day", name: "../x" } }).status).toBe(400);
    expect(copies.goBack("dog-1", { copy: DAY })).toEqual({ status: 202, body: { going: { copy: DAY, startedAt: 1_000 } } });
    expect(copies.goBack("dog-1", { copy: DAY })).toMatchObject({ status: 409, body: { code: "going" } });
    expect((await copies.list("dog-1")).body).toMatchObject({ going: { copy: DAY, startedAt: 1_000 }, last: null });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(calls.filter((call) => call.method === "POST")).toEqual([{ url: "https://computers.test/v1/box/desktops/dog-1/go-back", method: "POST", body: { copy: DAY, stop: true }, key: "Bearer test-key" }]);
    clock = 190_000;
    const went = { went: true as const, copy: DAY, savedAt: "2026-12-17T20:47:56.921Z", before: "2026-12-19T18:09:29.005Z" };
    finish({ went });
    await copies.settled("dog-1");
    expect(told).toEqual([["dog-1", went]]);
    expect((await copies.list("dog-1")).body).toMatchObject({ going: null, last: { copy: DAY, at: 190_000, went } });
    clock = 190_000 + LAST_SHOWN_MS;
    expect((await copies.list("dog-1")).body).toMatchObject({ going: null, last: null });
  });

  it("refuses while the dog is working, and says it cannot tell how a return the service gave up on ended", async () => {
    const { calls, send } = service({ went: () => ({ error: { code: "go_back_failed", message: "x" } }) });
    let working = true;
    const copies = createBoxCopies({ onBox: () => true, working: () => working, box: () => BOX, send });
    expect(copies.goBack("dog-1", { copy: DAY })).toMatchObject({ status: 409, body: { code: "working" } });
    expect(calls).toEqual([]);
    working = false;
    expect(copies.goBack("dog-1", { copy: DAY }).status).toBe(202);
    await copies.settled("dog-1");
    expect((await copies.list("dog-1")).body).toMatchObject({ last: { went: { went: false, why: "outcome unknown" } } });
  });
});

describe("whether a return that did not happen closed the dog's programs", () => {
  const told = async (why: string) => {
    const { send } = service({ went: () => ({ went: { went: false, why } }) });
    return await returned(BOX, send);
  };

  it.each(["could not save", "could not keep the current state", "changed", "working", "unknown"])("says so when the service answers %s, which it gives only after closing them", async (why) => {
    expect(await told(why)).toEqual({ went: false, why, stopped: true });
  });

  it.each(["no such copy", "copy not sound", "box not answering", "moved", "could not set the copy"])("adds nothing to %s", async (why) => {
    expect(await told(why)).toEqual({ went: false, why });
  });
});

async function returned(box: typeof BOX, send?: typeof fetch): Promise<WentBack | undefined> {
  let said: WentBack | undefined;
  const copies = createBoxCopies({ onBox: () => true, working: () => false, box: () => box, send, wentBack: (_dog, went) => { said = went; } });
  copies.goBack("dog-1", { copy: DAY });
  await copies.settled("dog-1");
  return said;
}

const answering = (status: number, text: string) => (async () => new Response(text, { status })) as typeof fetch;

const failing = (error: Error) => (async () => { throw error; }) as typeof fetch;

const dropped = (code: string) => new TypeError("fetch failed", { cause: Object.assign(new Error(code), { code }) });

describe("what a return says when the service gives no plain answer", () => {
  const nothingDone = { went: false, why: "box not answering" };
  const unknown = { went: false, why: "outcome unknown" };

  it.each([
    ["a refusal", 409, '{"error":{"code":"dog_moving","message":"x"}}', nothingDone],
    ["a failure before the return started", 500, '{"error":{"code":"internal","message":"x"}}', nothingDone],
    ["a failure after it started", 200, '  {"error":{"code":"go_back_failed","message":"x"}}', unknown],
    ["a gateway page", 524, "<html>timeout</html>", unknown],
    ["an error without a code", 502, '{"error":"bad gateway"}', unknown],
    ["an answer cut short", 200, "    ", unknown],
    ["an answer of another shape", 200, '{"went":{"went":true}}', unknown],
  ])("reads %s", async (_name, status, text, went) => {
    expect(await returned(BOX, answering(status, text))).toEqual(went);
  });

  it.each([
    ["a name that does not resolve", dropped("ENOTFOUND"), nothingDone],
    ["a refused connection", dropped("ECONNREFUSED"), nothingDone],
    ["a connection reset after sending", dropped("ECONNRESET"), unknown],
    ["a wait that ran out", new DOMException("timed out", "TimeoutError"), unknown],
  ])("reads %s", async (_name, error, went) => {
    expect(await returned(BOX, failing(error))).toEqual(went);
  });

  it("tells a connection lost on the way back from one that never opened, over a real connection", async () => {
    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write("   ", () => res.destroy());
    });
    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    const box = { api: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, key: "test-key" };
    expect(await returned(box)).toEqual(unknown);
    server.closeAllConnections();
    await new Promise((closed) => server.close(closed));
    expect(await returned(box)).toEqual(nothingDone);
  });
});
