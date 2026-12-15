import { describe, expect, it } from "vitest";
import type { WorkState } from "../../shared/work-state.ts";
import { atRest, closeBoxScreen, createBoxRoom, openedBroken, openScreensIn, saysBoxFull } from "./box-room.ts";

const BOX = { api: "https://computers.example.test/v1", key: "ldk_box_test_key" };
const MINUTE = 60_000;

interface Screen { dog: string; idleMs: number }

function box(shards: Screen[][], options: { most?: number; closes?: (dog: string) => Promise<void>; silent?: boolean; stopsWaiting?: boolean; keeps?: boolean } = {}) {
  const { most = 2, closes = async () => {}, silent = false, stopsWaiting = false, keeps = false } = options;
  const calls: string[] = [];
  const send = (async (url: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    calls.push(`${method} ${url.slice(BOX.api.length)}`);
    expect((init.headers as Record<string, string>).authorization).toBe(`Bearer ${BOX.key}`);
    if (silent) throw new TypeError("fetch failed");
    if (method === "GET") return Response.json({ maxDesktops: most, shards: shards.map((desktops, shard) => ({ shard, status: { box: { maxDesktops: most }, desktops: desktops.map((desktop) => ({ ...desktop, restarts: 0 })) } })) });
    const dog = url.split("/").at(-1)!;
    await closes(dog);
    for (const desktops of keeps ? [] : shards) {
      const at = desktops.findIndex((desktop) => desktop.dog === dog);
      if (at >= 0) desktops.splice(at, 1);
    }
    return stopsWaiting ? Response.json({ error: { code: "box_starting" } }, { status: 503 }) : Response.json({ closed: true });
  }) as typeof fetch;
  return { calls, send, closed: () => calls.filter((line) => line.startsWith("DELETE ")).map((line) => line.split("/").at(-1)) };
}

const roomIn = (there: ReturnType<typeof box>, busy: string[] = []) => createBoxRoom({ inUse: (dog) => busy.includes(dog), service: () => BOX, send: there.send, slowMs: 30 });

describe("room on a full cloud computer", () => {
  it("comes from the screen nobody has used for the longest", async () => {
    const there = box([[{ dog: "rex", idleMs: 2 * MINUTE }, { dog: "fig", idleMs: 9 * MINUTE }]]);
    expect(await roomIn(there).make()).toBe(true);
    expect(there.closed()).toEqual(["fig"]);
  });

  it("never comes from a dog in use or one whose screen was just used", async () => {
    const there = box([[{ dog: "rex", idleMs: 9 * MINUTE }, { dog: "fig", idleMs: 20_000 }]]);
    expect(await roomIn(there, ["rex"]).make()).toBe(false);
    expect(there.closed()).toEqual([]);
  });

  it("is ready only once the old screen is closed all the way", async () => {
    let finish = () => {};
    const there = box([[{ dog: "rex", idleMs: 2 * MINUTE }, { dog: "fig", idleMs: 9 * MINUTE }]], { closes: () => new Promise((resolve) => { finish = resolve; }) });
    let ready = false;
    const making = roomIn(there).make().then((made) => { ready = made; });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(there.closed()).toEqual(["fig"]);
    expect(ready).toBe(false);
    finish();
    await making;
    expect(ready).toBe(true);
  });

  it("gives a close that outlasts the service's own wait more time, and is there once that screen is off the list", async () => {
    const screens = () => [[{ dog: "rex", idleMs: 2 * MINUTE }, { dog: "fig", idleMs: 9 * MINUTE }]];
    const slow = box(screens(), { stopsWaiting: true });
    const started = Date.now();
    expect(await roomIn(slow).make()).toBe(true);
    expect(Date.now() - started).toBeGreaterThanOrEqual(25);
    expect(slow.closed()).toEqual(["fig"]);
    const stuck = box(screens(), { stopsWaiting: true, keeps: true });
    expect(await roomIn(stuck).make()).toBe(false);
  });

  it("gives two dogs asking at once a place each", async () => {
    const there = box([[{ dog: "rex", idleMs: 2 * MINUTE }, { dog: "fig", idleMs: 9 * MINUTE }]], { closes: () => new Promise((resolve) => setTimeout(resolve, 20)) });
    const room = roomIn(there);
    expect(await Promise.all([room.make(), room.make()])).toEqual([true, true]);
    expect(there.closed()).toEqual(["fig", "rex"]);
  });

  it("leaves the screens of a computer with places free alone", async () => {
    const there = box([[{ dog: "rex", idleMs: 2 * MINUTE }, { dog: "fig", idleMs: 3 * MINUTE }], [{ dog: "ash", idleMs: 14 * MINUTE }]]);
    expect(await roomIn(there).make()).toBe(true);
    expect(there.closed()).toEqual(["fig"]);
  });

  it("is already there when somebody closed a screen meanwhile", async () => {
    const there = box([[{ dog: "rex", idleMs: 9 * MINUTE }]]);
    expect(await roomIn(there).make()).toBe(true);
    expect(there.closed()).toEqual([]);
  });

  it("is not there when the cloud computer does not answer or is not set up", async () => {
    expect(await roomIn(box([], { silent: true })).make()).toBe(false);
    expect(await createBoxRoom({ inUse: () => false, service: () => null }).make()).toBe(false);
  });
});

describe("the cloud computer's answers", () => {
  it("name each open screen, how long it has been unused, whether its computer is full and whether it lost its picture", () => {
    expect(openScreensIn({ maxDesktops: 2, shards: [
      { shard: 0, status: { desktops: [{ dog: "rex", idleMs: 5, restarts: 0 }, { dog: "fig", restarts: 3 }, { idleMs: 1 }] } },
      { shard: 1, status: { box: { maxDesktops: 6 }, desktops: [{ dog: "ash", idleMs: 7 }] } },
      { shard: 2, status: null },
    ] })).toEqual([
      { dog: "rex", idleMs: 5, crowded: true, lostParts: false },
      { dog: "fig", idleMs: 0, crowded: true, lostParts: true },
      { dog: "ash", idleMs: 7, crowded: false, lostParts: false },
    ]);
    for (const view of [null, undefined, "down", {}, { shards: "x" }]) expect(openScreensIn(view)).toEqual([]);
  });

  it("say full, and say when a screen opened broken", () => {
    expect(saysBoxFull(429, { error: { code: "box_full" } })).toBe(true);
    expect(saysBoxFull(429, { error: { code: "slow_down" } })).toBe(false);
    expect(saysBoxFull(503, { error: { code: "box_full" } })).toBe(false);
    expect(openedBroken({ desktop: { dog: "rex", restarts: 1 } })).toBe(true);
    for (const answer of [{ desktop: { dog: "rex", restarts: 0 } }, { desktop: { dog: "rex" } }, {}, null]) expect(openedBroken(answer)).toBe(false);
  });

  it("tell whether a close went through", async () => {
    expect(await closeBoxScreen(BOX, "rex", box([[{ dog: "rex", idleMs: 1 }]]).send)).toBe(true);
    expect(await closeBoxScreen(BOX, "rex", box([], { silent: true }).send)).toBe(false);
  });
});

describe("a dog at rest", () => {
  const states: Array<[WorkState, boolean]> = [
    [{ kind: "idle" }, true],
    [{ kind: "stopped", cause: "you" }, true],
    [{ kind: "running" }, false],
    [{ kind: "needs-you" }, false],
    [{ kind: "waiting-on-dog", dogs: [] }, false],
    [{ kind: "waiting-for-usage" }, false],
    [{ kind: "waiting-for-computer" }, false],
    [{ kind: "waiting-for-files" }, false],
    [{ kind: "retrying" }, false],
  ];

  it.each(states)("is judged by its chat and every side job: %o", (work, resting) => {
    expect(atRest({ work })).toBe(resting);
    expect(atRest({ work: { kind: "idle" }, tasks: [{ work }] })).toBe(resting);
  });

  it("includes one that never worked", () => {
    expect(atRest({})).toBe(true);
    expect(atRest({ tasks: [{}] })).toBe(true);
  });
});
