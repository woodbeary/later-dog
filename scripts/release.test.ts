import { describe, expect, it } from "vitest";
import { devCodeWatcher } from "../deploy/laterdog/home/runtime/dev-code.mjs";
import { createHttpStore } from "../deploy/laterdog/home/runtime/sync.mjs";
import { pointerFor, POINTER_KEY } from "./dev-home.mjs";
import { historyKey, historyPrefix, PointerMoved, pointerStore } from "./home-pointer.mjs";
import { awaitSwitch, checksOutcome, isRepeat, parseArgs, pointerKeyFor, releaseId, releaseLabel, releasePointer, rollbackPointer, rollbackPlan, runningCode, runsLine, sameRule, statusLines, switchPointer, withRule } from "./release.mjs";

type Stored = { body: string; etag: string };
type Conditions = { etagMatches?: string; etagDoesNotMatch?: string };

function fakeBucket() {
  const objects = new Map<string, Stored>();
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
      await Promise.resolve();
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

const commitA = "a".repeat(40);
const commitB = "b".repeat(40);
const hashA = "1".repeat(64);
const hashB = "2".repeat(64);
const hashC = "3".repeat(64);
const A = releasePointer({ hash: hashA, commit: commitA, label: releaseLabel(commitA, "first", true), when: "now", at: new Date("2026-12-08T10:00:00Z") });
const B = releasePointer({ hash: hashB, commit: commitB, label: releaseLabel(commitB, "second", true), when: "now", at: new Date("2026-12-08T11:00:00Z") });

function stored(bucket: ReturnType<typeof fakeBucket>, key = POINTER_KEY) {
  const object = bucket.objects.get(key);
  return object ? JSON.parse(object.body) : null;
}

function opener(bucket: ReturnType<typeof fakeBucket>, key = POINTER_KEY) {
  return <T,>(use: (pointers: ReturnType<typeof pointerStore>, bucket: ReturnType<typeof fakeBucket>) => Promise<T>) => use(pointerStore(bucket, key), bucket);
}

function healthSequence(...answers: Array<{ pid: number; bundlePrefix: string | null } | null>) {
  return async () => (answers.length > 1 ? answers.shift()! : answers[0]);
}

const quick = () => {
  let clock = 0;
  return { now: () => clock, wait: async (ms: number) => { clock += ms; }, everyMs: 5_000 };
};

describe("release pointers", () => {
  it("names a release by its commit, marks a quiet one, and keeps the fields every home already reads", () => {
    expect(releaseId(commitA)).toBe("rel-aaaaaaaaaaaa");
    expect(A).toEqual({ hash: hashA, label: "main aaaaaaaaa first", at: "2026-12-08T10:00:00.000Z", commit: commitA, id: "rel-aaaaaaaaaaaa" });
    expect(releasePointer({ hash: hashA, commit: commitA, label: "x", when: "away", at: new Date(0) }).when).toBe("away");
    expect(releasePointer({ hash: hashA, commit: commitA, label: "x", when: "hand-over", at: new Date(0) }).when).toBe("hand-over");
    expect(releaseLabel(commitB, "a test home only", false)).toBe("bbbbbbbbb a test home only");
  });

  it("releases to a person's home on the shared key and to a test home only on its own", () => {
    expect(pointerKeyFor("https://he6e3bd4d404f3dfb6be1a40b-home.later.dog", undefined)).toBe(POINTER_KEY);
    expect(pointerKeyFor("https://hdd7dd0f8e579ef57f10290f4-hometest.later.dog", "c".repeat(64))).toBe(`dev-code/test/${"c".repeat(64)}/current.json`);
    expect(() => pointerKeyFor("https://hdd7dd0f8e579ef57f10290f4-hometest.later.dog", undefined)).toThrow("--state");
  });

  it("records the pointer each write replaces and keeps every pointer it wrote or replaced", async () => {
    const bucket = fakeBucket();
    const pointers = pointerStore(bucket, POINTER_KEY);
    const old = pointerFor(hashC, "5a77a30af", new Date("2026-12-01T00:00:00Z"), "5".repeat(40));
    await bucket.put(POINTER_KEY, JSON.stringify(old));
    await pointers.write(A, await pointers.read());
    await pointers.write(B, await pointers.read());
    expect(stored(bucket)).toEqual({ ...B, replaces: { ...A } });
    expect(await pointers.history()).toEqual([historyKey(POINTER_KEY, old), historyKey(POINTER_KEY, A), historyKey(POINTER_KEY, B)].sort());
    expect(await pointers.kept(A)).toEqual({ ...A, replaces: old });
    expect(historyPrefix(`dev-code/test/${"c".repeat(64)}/current.json`)).toBe(`dev-code/test/${"c".repeat(64)}/releases/`);
  });

  it("lets only one of two releases started together switch the home", async () => {
    const bucket = fakeBucket();
    const pointers = pointerStore(bucket, POINTER_KEY);
    await pointers.write(A, await pointers.read());
    const seen = await pointers.read();
    const both = await Promise.allSettled([pointers.write(B, seen), pointers.write({ ...B, hash: hashC, id: "rel-cccccccccccc" }, seen)]);
    expect(both.map((result) => result.status)).toEqual(["fulfilled", "rejected"]);
    expect((both[1] as PromiseRejectedResult).reason).toBeInstanceOf(PointerMoved);
    expect((both[1] as PromiseRejectedResult).reason.message).toContain("nothing was switched");
    expect(stored(bucket).hash).toBe(hashB);
  });

  it("refuses a later.dog Dev save that read the pointer before a release moved it", async () => {
    const bucket = fakeBucket();
    const pointers = pointerStore(bucket, POINTER_KEY);
    const saveSaw = await pointers.read();
    await pointers.write(A, await pointers.read());
    await expect(pointers.write(pointerFor(hashC, "abc+local", new Date(), "c".repeat(40)), saveSaw)).rejects.toThrow(PointerMoved);
    expect(stored(bucket).id).toBe(A.id);
  });

  it("treats releasing the commit already released as no change", () => {
    expect(isRepeat({ ...A, replaces: null }, commitA)).toBe(true);
    expect(isRepeat({ ...A, replaces: null }, commitB)).toBe(false);
    expect(isRepeat(null, commitA)).toBe(false);
    expect(isRepeat(pointerFor(hashA, "aaaaaaaaa+local", new Date(), commitA), commitA)).toBe(false);
  });
});

describe("switching and taking it back", () => {
  it("waits until the home's health shows the new bundle", async () => {
    const bucket = fakeBucket();
    const lines: string[] = [];
    const read = healthSequence({ pid: 7, bundlePrefix: hashA.slice(0, 16) }, null, { pid: 9, bundlePrefix: hashB.slice(0, 16) });
    await opener(bucket)((pointers) => pointers.write(A, { pointer: null, etag: null }));
    const seen = await opener(bucket)((pointers) => pointers.read());
    const result = await switchPointer({ open: opener(bucket), read, next: B, seen, limitMs: 60_000, name: "home", log: (line: string) => lines.push(line), ...quick() });
    expect(result.switched).toBe(true);
    expect(stored(bucket)).toEqual({ ...B, replaces: A });
    expect(lines.at(-1)).toContain(`runs bundle ${hashB.slice(0, 16)}`);
  });

  it("gives a release that is already waiting a new rule, keeping the code and what it replaced", async () => {
    expect(sameRule(B, "now")).toBe(true);
    expect(sameRule(B, "hand-over")).toBe(false);
    expect(sameRule({ ...B, when: "hand-over" }, "hand-over")).toBe(true);
    expect(withRule({ ...B, when: "away" }, "now")).toEqual(B);
    expect(withRule(B, "hand-over")).toEqual({ ...B, when: "hand-over" });
    const bucket = fakeBucket();
    const lines: string[] = [];
    await opener(bucket)((pointers) => pointers.write(A, { pointer: null, etag: null }));
    await opener(bucket)(async (pointers) => pointers.write(B, await pointers.read()));
    expect(stored(bucket)).toEqual({ ...B, replaces: A });
    const seen = await opener(bucket)((pointers) => pointers.read());
    const read = healthSequence({ pid: 7, bundlePrefix: hashA.slice(0, 16) }, { pid: 7, bundlePrefix: hashA.slice(0, 16) }, { pid: 9, bundlePrefix: hashB.slice(0, 16) });
    const result = await switchPointer({ open: opener(bucket), read, next: withRule(seen.pointer, "hand-over"), seen, limitMs: 60_000, name: "home", log: (line: string) => lines.push(line), ...quick() });
    expect(result.switched).toBe(true);
    expect(stored(bucket)).toEqual({ ...B, when: "hand-over", replaces: A });
    expect(lines[0]).toMatch(/^home keeps rel-bbbbbbbbbbbb \(\w{12}\) and now switches at once and starts the running turns again on the new code$/);
  });

  it("puts the previous pointer back and fails when the home went back to the code it ran before", async () => {
    const bucket = fakeBucket();
    await opener(bucket)((pointers) => pointers.write(A, { pointer: null, etag: null }));
    const seen = await opener(bucket)((pointers) => pointers.read());
    const before = stored(bucket);
    const read = healthSequence({ pid: 7, bundlePrefix: hashA.slice(0, 16) }, { pid: 7, bundlePrefix: hashA.slice(0, 16) }, { pid: 8, bundlePrefix: hashA.slice(0, 16) });
    await expect(switchPointer({ open: opener(bucket), read, next: B, seen, limitMs: 60_000, name: "home", log: () => {}, ...quick() })).rejects.toThrow(/went back to the code it ran before .*the pointer is back on rel-aaaaaaaaaaaa/);
    expect(stored(bucket)).toEqual(before);
    expect(await pointerStore(bucket, POINTER_KEY).kept(B)).toEqual({ ...B, replaces: A });
  });

  it("leaves a release waiting while dogs work, saying it never cuts their work", async () => {
    const key = `dev-code/test/${"c".repeat(64)}/current.json`;
    const bucket = fakeBucket();
    const lines: string[] = [];
    const working = healthSequence({ pid: 7, bundlePrefix: null });
    const waiting = await switchPointer({ open: opener(bucket, key), read: working, next: A, seen: { pointer: null, etag: null }, limitMs: 60_000, name: "test-desk4", log: (line: string) => lines.push(line), ...quick() });
    expect(waiting.switched).toBe(false);
    expect(stored(bucket, key)).toEqual({ ...A, replaces: null });
    expect(lines).toEqual([
      "test-desk4 takes rel-aaaaaaaaaaaa (111111111111): it switches as soon as no dog is working, never cutting work already running; it replaces no pushed code",
      "test-desk4 has not taken rel-aaaaaaaaaaaa (111111111111) after 1 min; it switches as soon as no dog is working, never cutting work already running, and pnpm release status shows when it runs",
    ]);
  });

  it("removes a first pointer again when a release marked to hand over never ran, and leaves a quiet release waiting", async () => {
    const key = `dev-code/test/${"c".repeat(64)}/current.json`;
    const bucket = fakeBucket();
    const idle = healthSequence({ pid: 7, bundlePrefix: null });
    await expect(switchPointer({ open: opener(bucket, key), read: idle, next: { ...A, when: "hand-over" }, seen: { pointer: null, etag: null }, limitMs: 60_000, name: "test-desk4", log: () => {}, ...quick() })).rejects.toThrow(/did not run rel-aaaaaaaaaaaa .* within 1 min .*the pointer is back on no pushed code/);
    expect(stored(bucket, key)).toBeNull();
    const quiet = { ...B, when: "away" };
    const waiting = await switchPointer({ open: opener(bucket, key), read: idle, next: quiet, seen: { pointer: null, etag: null }, limitMs: 60_000, name: "test-desk4", log: () => {}, ...quick() });
    expect(waiting.switched).toBe(false);
    expect(stored(bucket, key)).toEqual({ ...quiet, replaces: null });
  });

  it("rolls back to the exact pointer that was replaced, and from a first release to none", async () => {
    const key = `dev-code/test/${"c".repeat(64)}/current.json`;
    const bucket = fakeBucket();
    await opener(bucket, key)((pointers) => pointers.write(A, { pointer: null, etag: null }));
    const firstA = stored(bucket, key);
    await opener(bucket, key)(async (pointers) => pointers.write(B, await pointers.read()));
    const lines: string[] = [];
    const read = healthSequence({ pid: 9, bundlePrefix: hashB.slice(0, 16) }, { pid: 10, bundlePrefix: hashA.slice(0, 16) });
    const back = await rollbackPointer({ open: opener(bucket, key), read, name: "test-desk4", personal: false, limitMs: 60_000, log: (line: string) => lines.push(line), ...quick() });
    expect(back.restored).toEqual(firstA);
    expect(stored(bucket, key)).toEqual(firstA);
    expect(lines[0]).toBe("test-desk4 goes back to rel-aaaaaaaaaaaa (111111111111) from rel-bbbbbbbbbbbb (222222222222): it switches as soon as no dog is working, never cutting work already running");
    const none = await rollbackPointer({ open: opener(bucket, key), read, name: "test-desk4", personal: false, limitMs: 60_000, log: (line: string) => lines.push(line), ...quick() });
    expect(none.restored).toBeNull();
    expect(stored(bucket, key)).toBeNull();
    expect(lines.at(-1)).toContain("goes back to the code every test home shares");
  });

  it("rolls back as soon as no dog is working, or hands running turns over when told to", async () => {
    const key = `dev-code/test/${"c".repeat(64)}/current.json`;
    const bucket = fakeBucket();
    await opener(bucket, key)((pointers) => pointers.write(A, { pointer: null, etag: null }));
    const firstA = stored(bucket, key);
    await opener(bucket, key)(async (pointers) => pointers.write(B, await pointers.read()));
    const lines: string[] = [];
    const working = healthSequence({ pid: 9, bundlePrefix: hashB.slice(0, 16) });
    const waiting = await rollbackPointer({ open: opener(bucket, key), read: working, name: "test-desk4", personal: false, limitMs: 60_000, log: (line: string) => lines.push(line), ...quick() });
    expect(waiting).toEqual({ restored: firstA, switched: false });
    expect(lines.at(-1)).toContain("has not gone back to rel-aaaaaaaaaaaa (111111111111) after 1 min; it switches as soon as no dog is working");
    const urgent = fakeBucket();
    await opener(urgent, key)((pointers) => pointers.write(A, { pointer: null, etag: null }));
    await opener(urgent, key)(async (pointers) => pointers.write(B, await pointers.read()));
    await expect(rollbackPointer({ open: opener(urgent, key), read: working, name: "test-desk4", personal: false, limitMs: 60_000, handOver: true, log: () => {}, ...quick() })).rejects.toThrow(/has not gone back to rel-aaaaaaaaaaaa/);
    expect(stored(urgent, key)).toMatchObject({ id: "rel-aaaaaaaaaaaa", when: "hand-over" });
  });

  it("refuses to roll back a pointer that does not say what it replaced", () => {
    expect(() => rollbackPlan(null)).toThrow("nothing to roll back");
    expect(() => rollbackPlan(pointerFor(hashA, "5a77a30af", new Date(0), "5".repeat(40)))).toThrow("release the commit you want instead");
    expect(rollbackPlan({ ...A, replaces: null })).toEqual({ remove: true });
  });

  it("gives up only after its limit, counted from the moment the pointer was written", async () => {
    const timing = quick();
    const outcome = await awaitSwitch({ read: async () => ({ pid: 7, bundlePrefix: null, release: null }), before: { pid: 7 }, hash: hashA, since: 0, limitMs: 30_000, ...timing });
    expect(outcome.outcome).toBe("not-yet");
    expect(timing.now()).toBe(30_000);
  });
});

describe("what the home says it runs", () => {
  it("says whether the window comes from the release or from the image", () => {
    const release = { id: "rel-aaaaaaaaaaaa", label: "main aaaaaaaaa first", commit: commitA };
    const build = { serverSha256: "f".repeat(64), bundlePrefix: hashA.slice(0, 16), release };
    expect(runsLine(runningCode({ pid: 12, cloudHomeBuild: { ...build, window: "release" } })))
      .toBe(`runs bundle ${hashA.slice(0, 16)}, rel-aaaaaaaaaaaa (main aaaaaaaaa first, aaaaaaaaaaaa), its window from that bundle, server pid 12`);
    expect(runsLine(runningCode({ pid: 12, cloudHomeBuild: { ...build, window: "image" } })))
      .toBe(`runs bundle ${hashA.slice(0, 16)}, rel-aaaaaaaaaaaa (main aaaaaaaaa first, aaaaaaaaaaaa), its window from its image, server pid 12`);
  });

  it("reads the release a bundle names from the home's health", () => {
    const release = { id: "rel-aaaaaaaaaaaa", label: "main aaaaaaaaa first", commit: commitA };
    const seen = runningCode({ pid: 12, cloudHomeBuild: { serverSha256: "f".repeat(64), bundlePrefix: hashA.slice(0, 16), release } });
    expect(seen).toEqual({ refused: [], pid: 12, bundlePrefix: hashA.slice(0, 16), release, window: null });
    expect(runningCode({ pid: 12, refusedBundles: [hashB.slice(0, 16)] }).refused).toEqual([hashB.slice(0, 16)]);
    expect(statusLines({ name: "test-desk4", pointer: { ...A, replaces: null }, seen })).toEqual([
      `pointer: rel-aaaaaaaaaaaa (111111111111), commit ${commitA}, written 2026-12-08T10:00:00.000Z`,
      "  replaced: no pushed code",
      `test-desk4 runs bundle ${hashA.slice(0, 16)}, rel-aaaaaaaaaaaa (main aaaaaaaaa first, aaaaaaaaaaaa), server pid 12`,
      "test-desk4 runs what the pointer names",
    ]);
    const older = runningCode({ pid: 3, cloudHomeBuild: { serverSha256: "f".repeat(64) } });
    expect(statusLines({ name: "home", pointer: { ...B, when: "away", replaces: A }, seen: older }).slice(1)).toEqual([
      "  replaced: rel-aaaaaaaaaaaa (111111111111)",
      "home runs its image's own server, server pid 3",
      "home has not taken rel-bbbbbbbbbbbb (222222222222, once its person is away) yet; it switches once its person has been away a while and no dog is working",
    ]);
    expect(statusLines({ name: "home", pointer: { ...B, replaces: A }, seen: older }).at(-1)).toBe("home has not taken rel-bbbbbbbbbbbb (222222222222) yet; it switches as soon as no dog is working, never cutting work already running");
    expect(statusLines({ name: "home", pointer: { ...B, when: "hand-over", replaces: A }, seen: older }).at(-1)).toBe("home has not taken rel-bbbbbbbbbbbb (222222222222) yet; it switches at once and starts the running turns again on the new code");
  });

  it("states when the home has no health checks to run instead of passing them", () => {
    expect(checksOutcome({ code: 1, stdout: "", stderr: "diagnostics: there is no checks to read; choose diagnostics, timings" })).toEqual({ ok: null, text: "checks not available: this checkout's pnpm diagnostics has no checks view" });
    expect(checksOutcome({ code: 0, stdout: "all good\n", stderr: "" })).toEqual({ ok: true, text: "all good" });
    expect(checksOutcome({ code: 1, stdout: "1 failing\n", stderr: "" }).ok).toBe(false);
  });

  it("reads commands and refuses unknown ones", () => {
    expect(parseArgs(["when-quiet", "--home", "test-desk4", "--state", "c".repeat(64), "--wait", "5"])).toMatchObject({ command: "when-quiet", home: "test-desk4", waitMs: 300_000 });
    expect(parseArgs(["ship"])).toMatch(/not a release command/);
    expect(parseArgs(["now", "--hand-over"])).toMatchObject({ command: "now", handOver: true });
    expect(parseArgs(["rollback", "--hand-over"])).toMatchObject({ command: "rollback", handOver: true });
    expect(parseArgs(["now"])).toMatchObject({ handOver: true });
    expect(parseArgs(["rollback"])).toMatchObject({ handOver: true });
    expect(parseArgs(["when-quiet"])).toMatchObject({ handOver: false });
    expect(parseArgs(["when-quiet", "--hand-over"])).toMatch(/--hand-over goes with now or rollback, not when-quiet/);
    expect(parseArgs(["now", "--home", "test-desk4", "--session", "x"])).toMatch(/not both/);
  });
});

describe("homes that predate release ids", () => {
  it("take a release pointer through the runtime they already run", async () => {
    const pointer = { ...B, when: "away", replaces: A };
    const fetcher = (async (url: string) => String(url).endsWith("/dev-code.json")
      ? new Response(JSON.stringify(pointer), { status: 200 })
      : new Response(new Uint8Array([1, 2, 3]), { status: 200 })) as typeof fetch;
    const store = createHttpStore("https://state.example", "t", fetcher);
    expect(await store.devCode()).toEqual({ hash: hashB, label: B.label, when: "away" });
    const switched: Array<{ hash: string; when?: string }> = [];
    const watcher = devCodeWatcher({ store, base: "/base", root: "/root", log: () => {}, unpack: async () => "/root/launcher.js", activity: async () => ({ idle: true, away: true }), onCode: async (next: { hash: string; when?: string }) => { switched.push(next); return true; } });
    expect(await watcher.tick()).toBe(true);
    expect(switched).toEqual([{ launcher: "/root/launcher.js", hash: hashB, label: B.label, when: "away" }]);
  });

  it("keep taking later.dog Dev saves, which now also record what they replaced", async () => {
    const bucket = fakeBucket();
    const pointers = pointerStore(bucket, POINTER_KEY);
    await pointers.write(A, await pointers.read());
    const save = pointerFor(hashC, "5a77a30af+local", new Date("2026-12-08T12:00:00Z"), "5".repeat(40));
    await pointers.write(save, await pointers.read());
    expect(stored(bucket)).toEqual({ ...save, replaces: A });
    const store = createHttpStore("https://state.example", "t", (async () => new Response(bucket.objects.get(POINTER_KEY)!.body)) as unknown as typeof fetch);
    expect(await store.devCode()).toEqual({ hash: hashC, label: "5a77a30af+local" });
  });
});
