import { beforeAll, describe, expect, it } from "vitest";
import { KEEP_DAYS, changedDogs, changedScript, dailyKey, diskNote, foundStoppedLine, holdScript, journalKey, keepDailyCopy, keptLine, notSavedLine, oldestSavedFirst, olderThanKept, restartPutOffLine, restoredLine, roundLine, writeJournal, madeRoomLine, noRoomLine, restScript, rested } from "../src/box-keeping";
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

describe("a restart that keeps each dog's files", () => {
  it("stops and continues the programs of each dog's own user and of nobody else", () => {
    expect(holdScript([30001, 30002], true)).toBe("pkill -STOP -U 30001\npkill -STOP -U 30002\ntrue");
    expect(holdScript([30001], false)).toBe("pkill -CONT -U 30001\ntrue");
    expect(holdScript([0, -1, 1.5, Number.NaN], true)).toBe("true");
  });

  it("says how many dogs it held and saved, and why a restart was put off, with the disk's use", () => {
    expect(keptLine({ present: ["dog-a", "dog-b", "dog-c"], saved: ["dog-b"], failed: [] })).toBe("laterdog computers: [box] held 3 dogs and saved the 1 with changes since their last copy before the restart; 2 had none");
    expect(keptLine({ present: ["dog-a"], saved: ["dog-a"], failed: [] })).toBe("laterdog computers: [box] held 1 dogs and saved the 1 with changes since their last copy before the restart");
    const disk = { diskTotalBytes: 20_000_000_000, diskUsedBytes: 18_900_000_000 };
    expect(diskNote(disk)).toBe("; the box's disk holds 18.9 of 20.0 GB, and a save needs room for the packed copy");
    expect(diskNote({})).toBe("");
    expect(restartPutOffLine(4, { present: ["dog-a", "dog-b"], saved: ["dog-b"], failed: ["dog-a"] }, disk)).toBe(
      "laterdog computers: [box] generation 4 keeps running and does not restart: 1 of its dogs with changes could not be saved (dog-a); the box's disk holds 18.9 of 20.0 GB, and a save needs room for the packed copy; it tries again after 30 min",
    );
    expect(restartPutOffLine(4, { present: [], saved: [], failed: [], unlisted: true }, {})).toBe(
      "laterdog computers: [box] generation 4 keeps running and does not restart: the box did not say which dogs are on it, so none could be saved; it tries again after 30 min",
    );
  });
});

describe("a resting dog's home leaving the box", () => {
  it("checks for the dog's programs, then for changes since its copy, and only then moves the home away and removes it", () => {
    const script = restScript("dog-a", 30001, Date.parse("2026-12-18T19:00:00.900Z"));
    const at = (part: string) => script.indexOf(part);
    expect(at("pgrep -U 30001")).toBeGreaterThan(0);
    expect(at("-newermt @1797620400")).toBeGreaterThan(at("pgrep -U 30001"));
    expect(at("mv '/home/dog/box/dog-a' '/home/dog/box/.leaving-dog-a'")).toBeGreaterThan(at("-newermt @1797620400"));
    expect(script).toContain("-name '.cache'");
    expect(script.split("\n").filter((line) => line.includes("rm -rf")).every((line) => !line.includes("rm -rf '/home/dog/box/dog-a'"))).toBe(true);
  });

  it("removes nothing for a dog, user or copy time it cannot trust", () => {
    for (const script of [restScript("dog a'; rm -rf /", 30001, 1), restScript("dog-a", 0, 1), restScript("dog-a", 30001, 0), restScript("../x", 30001, 1)]) expect(script).toBe("echo 'kept unknown'");
  });

  it("reads what the box answered and takes anything unclear as kept", () => {
    expect(rested("gone 2048\n")).toEqual({ goneBytes: 2048 * 1024 });
    expect(rested("kept working\n")).toEqual({ kept: "working" });
    expect(rested("kept changed\n")).toEqual({ kept: "changed" });
    expect(rested("")).toEqual({ kept: "unknown" });
    expect(rested("mv: cannot move\n")).toEqual({ kept: "unknown" });
  });

  it("says what left and what the disk holds, or why nothing could leave", () => {
    const disk = { diskTotalBytes: 20 * 1024 ** 3, diskUsedBytes: 16 * 1024 ** 3 };
    expect(madeRoomLine([{ dog: "dog-a", bytes: 3 * 1024 ** 3, savedAt: "2026-12-18T19:00:00.000Z" }, { dog: "dog-b", bytes: 1024 ** 3, savedAt: "2026-12-18T18:00:00.000Z" }], disk)).toBe(
      "laterdog computers: [box] made room: took the homes of 2 resting dogs off the box (4.0 GB); the box's disk now holds 12.0 of 20.0 GB; each comes back from its saved copy at its next use: dog-a 2026-12-18T19:00:00.000Z, dog-b 2026-12-18T18:00:00.000Z",
    );
    expect(noRoomLine({ "in use": 2, changed: 1, working: 0 }, disk)).toBe("laterdog computers: [box] the box's disk holds 16.0 of 20.0 GB and no dog's home can leave it (2 in use, 1 changed)");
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
