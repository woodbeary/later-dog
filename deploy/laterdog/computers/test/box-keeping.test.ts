import { beforeAll, describe, expect, it } from "vitest";
import { KEEP_DAYS, changedDogs, changedScript, dailyKey, foundStoppedLine, journalKey, keepDailyCopy, notSavedLine, oldestSavedFirst, olderThanKept, restoredLine, roundLine, writeJournal } from "../src/box-keeping";
import { profileKey } from "../src/box-routes";

type Stored = { bytes: Uint8Array; customMetadata: Record<string, string>; uploaded: Date };

function memoryBucket(objects = new Map<string, Stored>()) {
  const view = (key: string, stored: Stored) => ({ key, size: stored.bytes.length, customMetadata: stored.customMetadata, uploaded: stored.uploaded });
  const bucket = {
    objects,
    async head(key: string) { const stored = objects.get(key); return stored ? view(key, stored) : null; },
    async get(key: string) { const stored = objects.get(key); return stored ? { ...view(key, stored), body: new Blob([stored.bytes]).stream() } : null; },
    async put(key: string, body: ReadableStream<Uint8Array>, options: { customMetadata?: Record<string, string> }) {
      objects.set(key, { bytes: new Uint8Array(await new Response(body).arrayBuffer()), customMetadata: options.customMetadata ?? {}, uploaded: new Date() });
    },
    async list({ prefix }: { prefix: string }) { return { objects: [...objects.entries()].filter(([key]) => key.startsWith(prefix)).map(([key, stored]) => view(key, stored)) }; },
    async delete(key: string) { objects.delete(key); },
  };
  return bucket as typeof bucket & R2Bucket;
}

beforeAll(() => {
  const scope = globalThis as unknown as { FixedLengthStream?: unknown };
  scope.FixedLengthStream ??= class extends TransformStream<Uint8Array, Uint8Array> { constructor(_length: number) { super(); } };
});

const bytes = (text: string) => new TextEncoder().encode(text);

describe("keeping each dog's home on the box", () => {
  it("asks the box which dogs changed since each one's own last save, skipping caches", () => {
    const script = changedScript(["dog-a", "dog-b"], { "dog-a": 1_765_000_000_500 });
    expect(script).toContain("find '/home/dog/box/dog-a' -xdev");
    expect(script).toContain("-newermt @1765000000 -print -quit");
    expect(script).toContain("find '/home/dog/box/dog-b' -xdev");
    expect(script).toContain("-newermt @0 -print -quit");
    expect(script).toContain("-name '.cache'");
    expect(script).toContain("-name 'Code Cache'");
    expect(script).toContain("echo 'dog-b'");
  });

  it("reads back only dogs it asked about", () => {
    expect(changedDogs("dog-b\nnoise\ndog-b\n", ["dog-a", "dog-b"])).toEqual(["dog-b"]);
    expect(changedDogs("", ["dog-a"])).toEqual([]);
  });

  it("saves the dog that waited longest first, never-saved dogs before all others", () => {
    expect(oldestSavedFirst(["recent", "never", "older"], { recent: 300, older: 100 })).toEqual(["never", "older", "recent"]);
  });

  it(`keeps the newest ${KEEP_DAYS} daily copies`, () => {
    const keys = Array.from({ length: 9 }, (_, index) => `p/2026-12-0${index + 1}.tgz`);
    expect(olderThanKept(keys)).toEqual(["p/2026-12-02.tgz", "p/2026-12-01.tgz"]);
  });

  it("copies the last save of an earlier day aside before a new day's save replaces it", async () => {
    const bucket = memoryBucket();
    bucket.objects.set(profileKey("registry", "dog-a"), { bytes: bytes("tuesday home"), customMetadata: { sha256: "a".repeat(64), savedAt: "2026-12-08T23:50:00.000Z" }, uploaded: new Date("2026-12-08T23:50:00Z") });
    const kept = await keepDailyCopy(bucket, "registry", "dog-a", new Date("2026-12-09T00:05:00Z"));
    expect(kept).toBe(dailyKey("registry", "dog-a", "2026-12-08"));
    const copy = bucket.objects.get(kept!);
    expect(new TextDecoder().decode(copy!.bytes)).toBe("tuesday home");
    expect(copy!.customMetadata.savedAt).toBe("2026-12-08T23:50:00.000Z");
    expect(await keepDailyCopy(bucket, "registry", "dog-a", new Date("2026-12-09T00:15:00Z"))).toBe(undefined);
  });

  it("makes no daily copy of a save from the same day or of a dog never saved", async () => {
    const bucket = memoryBucket();
    expect(await keepDailyCopy(bucket, "registry", "dog-a", new Date("2026-12-09T00:05:00Z"))).toBe(undefined);
    bucket.objects.set(profileKey("registry", "dog-a"), { bytes: bytes("x"), customMetadata: { savedAt: "2026-12-09T00:01:00.000Z" }, uploaded: new Date() });
    expect(await keepDailyCopy(bucket, "registry", "dog-a", new Date("2026-12-09T00:05:00Z"))).toBe(undefined);
    expect([...bucket.objects.keys()]).toEqual([profileKey("registry", "dog-a")]);
  });

  it("drops daily copies beyond the kept days", async () => {
    const bucket = memoryBucket();
    for (let day = 1; day <= KEEP_DAYS; day += 1) bucket.objects.set(dailyKey("registry", "dog-a", `2026-12-0${day}`), { bytes: bytes(String(day)), customMetadata: {}, uploaded: new Date() });
    bucket.objects.set(profileKey("registry", "dog-a"), { bytes: bytes("8"), customMetadata: { savedAt: "2026-12-08T10:00:00.000Z" }, uploaded: new Date() });
    await keepDailyCopy(bucket, "registry", "dog-a", new Date("2026-12-09T10:00:00Z"));
    const days = [...bucket.objects.keys()].filter((key) => key.includes("profiles-daily")).sort();
    expect(days).toHaveLength(KEEP_DAYS);
    expect(days[0]).toBe(dailyKey("registry", "dog-a", "2026-12-02"));
    expect(days.at(-1)).toBe(dailyKey("registry", "dog-a", "2026-12-08"));
  });

  it("writes log lines that say what was saved, what failed and why, and what a stopped box lost", () => {
    expect(notSavedLine("dog-a", "files changed", "the box gave no answer within 320000 ms")).toBe("laterdog computers: [box] could not save dog-a (files changed): the box gave no answer within 320000 ms");
    expect(restoredLine("dog-a", { dog: "dog-a", savedAt: "2026-12-07T05:59:00.000Z", bytes: 12 }, "restored")).toBe("laterdog computers: [box] restored dog-a from the copy saved 2026-12-07T05:59:00.000Z (12 bytes)");
    expect(restoredLine("dog-a", undefined, "started")).toBe("laterdog computers: [box] started dog-a: no saved copy");
    expect(foundStoppedLine(3, Date.parse("2026-12-10T01:52:00Z"), [{ dog: "dog-a", savedAt: "2026-12-07T05:59:00.000Z", bytes: 1 }])).toBe("laterdog computers: [box] generation 3 had stopped without saving (last seen running 2026-12-10T01:52:00.000Z); each dog comes back from its last saved copy, and work after that copy is gone: dog-a 2026-12-07T05:59:00.000Z");
    expect(roundLine(["dog-a"], [], 900, ["dog-b"])).toBe("laterdog computers: [box] save round: 1 saved (dog-a), 0 failed, 1 left for the next round (dog-b), 900 ms");
  });
});

describe("the box journal", () => {
  it("files each event under its day, time, kind and dog so one listing reads a dog's history", async () => {
    const bucket = memoryBucket();
    const event = { at: "2026-12-10T18:15:31.000Z", kind: "found-stopped" as const, line: "generation 3 had stopped" };
    expect(journalKey("registry", event)).toBe("box/registry/journal/2026-12-10/2026-12-10T18:15:31.000Z-found-stopped.json");
    await writeJournal(bucket, "registry", { ...event, kind: "saved", dog: "dog-a" });
    const [key] = bucket.objects.keys();
    expect(key).toBe("box/registry/journal/2026-12-10/2026-12-10T18:15:31.000Z-saved-dog-a.json");
    expect(JSON.parse(new TextDecoder().decode(bucket.objects.get(key)!.bytes))).toEqual({ ...event, kind: "saved", dog: "dog-a" });
  });
});
