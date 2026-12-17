import { describe, expect, it } from "vitest";
import { homeReader, watchStep } from "../cloudflare/release-runner/src/watch.mjs";
import { watchLine } from "../cloudflare/release-runner/src/pages.mjs";
import { pointerStore } from "./home-pointer.mjs";

type Conditions = { etagMatches?: string; etagDoesNotMatch?: string };

function standInBucket() {
  const objects = new Map<string, { body: string; etag: string }>();
  let made = 0;
  const view = (key: string) => {
    const object = objects.get(key);
    return object ? { key, etag: object.etag, size: object.body.length, text: async () => object.body } : null;
  };
  return {
    objects,
    async get(key: string) { return view(key); },
    async head(key: string) { return view(key); },
    async put(key: string, body: string, { onlyIf }: { onlyIf?: Conditions } = {}) {
      const now = objects.get(key);
      if (onlyIf?.etagMatches !== undefined && now?.etag !== onlyIf.etagMatches) return null;
      if (onlyIf?.etagDoesNotMatch === "*" && now) return null;
      made += 1;
      objects.set(key, { body: String(body), etag: `etag-${made}` });
      return { etag: `etag-${made}` };
    },
    async delete(key: string) { objects.delete(key); },
    async list({ prefix }: { prefix: string }) {
      return { objects: [...objects.keys()].filter((key) => key.startsWith(prefix)).map((key) => ({ key })), truncated: false };
    },
  };
}

const KEY = "dev-code/test/state/current.json";
const installedAt = Date.parse("2026-12-09T12:00:00Z");
const hashOld = "1".repeat(64);
const hashNew = "2".repeat(64);
const old = { hash: hashOld, label: "main old", at: "2026-12-09T11:00:00.000Z", commit: "a".repeat(40), id: "rel-aaaaaaaaaaaa" };
const next = { hash: hashNew, label: "main new", at: "2026-12-09T13:00:00.000Z", commit: "b".repeat(40), id: "rel-bbbbbbbbbbbb", when: "away" };

async function released() {
  const bucket = standInBucket();
  const pointers = pointerStore(bucket, KEY);
  await pointers.write(old, await pointers.read(), { replaces: null });
  await pointers.write(next, await pointers.read());
  return { bucket, pointers };
}

function standInHome() {
  const state = { pid: 10, bundlePrefix: hashOld.slice(0, 16) as string | null, refused: [] as string[], failingAfter: [] as string[], failingBefore: [] as string[] };
  const asked: { since: string; until?: string }[] = [];
  return {
    state,
    asked,
    home: {
      async health() { return { pid: state.pid, bundlePrefix: state.bundlePrefix, release: null, refused: state.refused }; },
      async checks({ since, until }: { since: string; until?: string; now: number }) {
        asked.push({ since, ...(until ? { until } : {}) });
        return { failed: until ? state.failingBefore : state.failingAfter, complete: true };
      },
    },
  };
}

async function walk(start: unknown, deps: Parameters<typeof watchStep>[1], steps: [number, () => void][]) {
  let watch = start;
  const told: { subject: string; text: string }[] = [];
  for (const [at, change] of steps) {
    change();
    const result = await watchStep(watch, { ...deps, now: at });
    watch = result.watch;
    if (result.tell) told.push(result.tell);
  }
  return { watch: watch as Record<string, unknown>, told };
}

const t = (text: string) => Date.parse(text);

describe("the release watch", () => {
  it("follows a release until the home runs it, checks it 30 min in against the time before it, and says so once", async () => {
    const { pointers } = await released();
    const { state, asked, home } = standInHome();
    state.failingAfter = ["pings"];
    state.failingBefore = ["pings"];
    const { watch, told } = await walk(null, { pointers, home, installedAt, name: "test-asleep", now: 0 }, [
      [t("2026-12-09T13:05:00Z"), () => {}],
      [t("2026-12-09T13:15:00Z"), () => {}],
      [t("2026-12-09T14:00:00Z"), () => { state.pid = 11; state.bundlePrefix = hashNew.slice(0, 16); }],
      [t("2026-12-09T14:20:00Z"), () => {}],
      [t("2026-12-09T14:30:00Z"), () => {}],
      [t("2026-12-09T14:40:00Z"), () => {}],
    ]);
    expect(watch.state).toBe("healthy");
    expect(told).toHaveLength(1);
    expect(told[0]!.subject).toBe("rel-bbbbbbbbbbbb runs and its checks pass");
    expect(told[0]!.text).toContain("pings failed before it too");
    expect(asked).toEqual([{ since: "2026-12-09T14:00:00.000Z" }, { since: "2026-12-09T12:30:00.000Z", until: "2026-12-09T13:00:00.000Z" }]);
    expect((await pointers.read()).pointer.hash).toBe(hashNew);
  });

  it("puts the release it replaced back when the home refused the bundle", async () => {
    const { pointers } = await released();
    const { state, home } = standInHome();
    const { watch, told } = await walk(null, { pointers, home, installedAt, name: "test-asleep", now: 0 }, [
      [t("2026-12-09T13:05:00Z"), () => {}],
      [t("2026-12-09T13:30:00Z"), () => { state.pid = 12; state.refused = [hashNew.slice(0, 16)]; }],
      [t("2026-12-09T13:40:00Z"), () => {}],
      [t("2026-12-09T13:50:00Z"), () => {}],
    ]);
    const now = (await pointers.read()).pointer;
    expect(now).toMatchObject({ hash: hashOld, id: "rel-aaaaaaaaaaaa", replaces: null });
    expect(watch.state).toBe("restored");
    expect(told).toHaveLength(1);
    expect(told[0]!.subject).toBe("rel-bbbbbbbbbbbb was taken back");
    expect(told[0]!.text).toContain("test-asleep refused rel-bbbbbbbbbbbb");
  });

  it("puts it back when a check fails that passed before the release, and only once", async () => {
    const { pointers } = await released();
    const { state, home } = standInHome();
    state.failingAfter = ["turns", "pings"];
    state.failingBefore = ["pings"];
    const { watch, told } = await walk(null, { pointers, home, installedAt, name: "home", now: 0 }, [
      [t("2026-12-09T13:05:00Z"), () => { state.pid = 11; state.bundlePrefix = hashNew.slice(0, 16); }],
      [t("2026-12-09T13:40:00Z"), () => {}],
      [t("2026-12-09T13:50:00Z"), () => { state.bundlePrefix = hashOld.slice(0, 16); }],
      [t("2026-12-09T14:00:00Z"), () => {}],
    ]);
    expect((await pointers.read()).pointer.hash).toBe(hashOld);
    expect(watch.state).toBe("restored");
    expect(told.map((tell) => tell.subject)).toEqual(["rel-bbbbbbbbbbbb was taken back"]);
    expect(told[0]!.text).toContain("checks failed where the release before passed: turns");
  });

  it("puts it back when the home stops running it, and leaves a pointer someone else moved alone", async () => {
    const { pointers } = await released();
    const { state, home } = standInHome();
    const started = await walk(null, { pointers, home, installedAt, name: "home", now: 0 }, [[t("2026-12-09T13:05:00Z"), () => { state.bundlePrefix = hashNew.slice(0, 16); }]]);
    expect(started.watch.state).toBe("checking");
    const third = { ...next, hash: "3".repeat(64), id: "rel-cccccccccccc", at: "2026-12-09T13:07:00.000Z" };
    const seen = await pointers.read();
    const raced = await walk(started.watch, { pointers: { ...pointers, read: async () => seen, write: async () => { throw new (await import("./home-pointer.mjs")).PointerMoved(KEY, third); } }, home, installedAt, name: "home", now: 0 }, [
      [t("2026-12-09T13:10:00Z"), () => { state.bundlePrefix = null; }],
    ]);
    expect(raced.watch.state).toBe("moved");
    expect(raced.told[0]!.text).toContain("rel-cccccccccccc");
    expect((await pointers.read()).pointer.hash).toBe(hashNew);
  });

  it("leaves releases written before it began alone, and says when a release is not taken in time without changing it", async () => {
    const { pointers } = await released();
    const { home } = standInHome();
    const early = await walk(null, { pointers, home, installedAt: t("2026-12-09T15:00:00Z"), name: "home", now: 0 }, [[t("2026-12-09T15:05:00Z"), () => {}], [t("2026-12-09T15:15:00Z"), () => {}]]);
    expect(early.watch.state).toBe("before-watching");
    expect(early.told).toEqual([]);
    const late = await walk(null, { pointers, home, installedAt, name: "home", now: 0 }, [[t("2026-12-09T13:05:00Z"), () => {}], [t("2026-12-11T13:05:00Z"), () => {}], [t("2026-12-11T13:15:00Z"), () => {}]]);
    expect(late.watch.state).toBe("not-taken");
    expect(late.told).toHaveLength(1);
    expect(late.told[0]!.text).toContain("Nothing was changed");
    expect((await pointers.read()).pointer.hash).toBe(hashNew);
    expect(watchLine(late.watch)).toContain("not taken yet");
  });

  it("waits as long for a release that switches once no dog is working as for one that waits for its person, and an hour for one that hands turns over", async () => {
    const plain = { hash: next.hash, label: next.label, at: next.at, commit: next.commit, id: next.id };
    for (const [pointer, state] of [[plain, "waiting"], [{ ...plain, when: "hand-over" }, "not-taken"]] as const) {
      const pointers = pointerStore(standInBucket(), KEY);
      await pointers.write(old, await pointers.read(), { replaces: null });
      await pointers.write(pointer, await pointers.read());
      const { home } = standInHome();
      const later = await walk(null, { pointers, home, installedAt, name: "home", now: 0 }, [[t("2026-12-09T13:05:00Z"), () => {}], [t("2026-12-09T15:05:00Z"), () => {}]]);
      expect(later.watch.state).toBe(state);
      expect(later.told).toHaveLength(state === "waiting" ? 0 : 1);
    }
  });

  it("reads the home with its health reader key, never a session", async () => {
    const seen: { url: string; authorization: string | null }[] = [];
    const fetchImpl = async (url: string, init: { headers: Record<string, string> }) => {
      seen.push({ url, authorization: init.headers.authorization ?? null });
      if (url.includes("/api/health")) return new Response(JSON.stringify({ pid: 4, cloudHomeBuild: { bundlePrefix: "abc" }, refusedBundles: ["def"] }));
      return new Response(JSON.stringify({ entries: url.includes("kind=turn.failed") ? [{ at: "2026-12-09T13:10:00.000Z", kind: "turn.failed", source: "home" }] : [] }));
    };
    const reader = homeReader({ url: "https://home.example/some/path", key: "hr_key", fetchImpl: fetchImpl as never });
    expect(await reader.health()).toEqual({ refused: ["def"], pid: 4, bundlePrefix: "abc", release: null, window: null });
    const checks = await reader.checks({ since: "2026-12-09T13:00:00.000Z", now: t("2026-12-09T13:30:00Z") });
    expect(checks.failed).toContain("turns");
    expect(seen.every((call) => call.authorization === "Health hr_key" && call.url.startsWith("https://home.example/api/"))).toBe(true);
    const down = homeReader({ url: "https://home.example", key: "k", fetchImpl: (async () => new Response("no", { status: 502 })) as never });
    expect(await down.health()).toBeNull();
    const unkeyed = homeReader({ url: "https://home.example", key: "k", fetchImpl: (async () => new Response(JSON.stringify({ app: "laterdog" }))) as never });
    expect(await unkeyed.health()).toBeNull();
  });
});
