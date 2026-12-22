import { beforeAll, describe, expect, it } from "vitest";
import { COPY_PARTS_AT_ONCE, COPY_PART_BYTES, copyInParts, incomingKey, storeInParts } from "../src/box-store";
import { memoryBucket, workerStreams } from "./memory-bucket";

beforeAll(workerStreams);

const bytes = (length: number): Uint8Array => Uint8Array.from({ length }, (_, index) => (index * 31 + 7) % 251);

describe("storing a dog's packed home in parts", () => {
  it("stores what the filler sends as one object once the filler is done", async () => {
    const bucket = memoryBucket();
    const stored = await storeInParts(bucket, "box/p/profiles-incoming/dog-a.tgz", async (sink) => {
      await sink(0, bytes(8));
      await sink(1, bytes(8));
      await sink(2, bytes(3));
      return { bytes: 19 };
    });
    expect(stored).toEqual({ bytes: 19 });
    expect(bucket.objects.get("box/p/profiles-incoming/dog-a.tgz")!.bytes.length).toBe(19);
    expect(bucket.uploads).toEqual([{ key: "box/p/profiles-incoming/dog-a.tgz", parts: [8, 8, 3], state: "complete" }]);
    expect(incomingKey("p", "dog-a", "box-1")).toBe("box/p/profiles-incoming/dog-a.box-1.tgz");
  });

  it("puts parts that land out of order back in order, and opens one upload however many parts arrive together", async () => {
    const bucket = memoryBucket();
    const stored = await storeInParts(bucket, "k", async (sink) => {
      await Promise.all([sink(2, bytes(3)), sink(0, bytes(8).fill(1)), sink(1, bytes(8).fill(2))]);
      return { bytes: 19 };
    });
    expect(stored).toEqual({ bytes: 19 });
    expect(bucket.uploads).toHaveLength(1);
    expect(Array.from(bucket.objects.get("k")!.bytes.slice(0, 16))).toEqual([1, 1, 1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 2, 2, 2, 2]);
  });

  it("copies several parts at a time and still lays them down in order", async () => {
    const bucket = memoryBucket();
    const source = bytes(10_000);
    bucket.objects.set("from", { bytes: source, customMetadata: {}, uploaded: new Date() });
    const loose = bucket as unknown as { get: (key: string, options?: { range?: { offset: number; length: number } }) => Promise<unknown> };
    const get = loose.get.bind(bucket);
    let reading = 0;
    let most = 0;
    loose.get = async (key, options) => {
      reading += 1;
      most = Math.max(most, reading);
      await new Promise((resolve) => setTimeout(resolve, options?.range?.offset === 0 ? 30 : 3));
      reading -= 1;
      return get(key, options);
    };
    expect(await copyInParts(bucket, "from", "to", {}, 1_000, 4)).toBe(10_000);
    expect(most).toBe(4);
    expect(bucket.objects.get("to")!.bytes).toEqual(source);
  });

  it("stores nothing when the filler gives a reason, fails, or sends nothing", async () => {
    const bucket = memoryBucket();
    expect(await storeInParts(bucket, "k", async (sink) => { await sink(0, bytes(4)); return "the pack failed"; })).toBe("the pack failed");
    await expect(storeInParts(bucket, "k", async (sink) => { await sink(0, bytes(4)); throw new Error("the box went away"); })).rejects.toThrow("the box went away");
    expect(await storeInParts(bucket, "k", async () => "this dog has no home on the box")).toBe("this dog has no home on the box");
    expect(await storeInParts(bucket, "k", async () => ({ bytes: 0 }))).toBe("nothing arrived to store");
    expect(bucket.objects.size).toBe(0);
    expect(bucket.uploads.map((upload) => upload.state)).toEqual(["aborted", "aborted"]);
  });

  it("copies an object of any size in equal parts, with the facts it is given", async () => {
    const bucket = memoryBucket();
    const source = bytes(2_500);
    bucket.objects.set("from", { bytes: source, customMetadata: { savedAt: "old" }, uploaded: new Date() });
    expect(await copyInParts(bucket, "from", "to", { sha256: "s", savedAt: "new" }, 1_000)).toBe(2_500);
    expect(bucket.objects.get("to")).toMatchObject({ bytes: source, customMetadata: { sha256: "s", savedAt: "new" } });
    expect(bucket.reads).toEqual([{ key: "from", offset: 0, length: 1_000 }, { key: "from", offset: 1_000, length: 1_000 }, { key: "from", offset: 2_000, length: 500 }]);
    expect(bucket.uploads.at(-1)).toEqual({ key: "to", parts: [1_000, 1_000, 500], state: "complete" });
    expect(await copyInParts(bucket, "from", "small", {}, 4_000)).toBe(2_500);
    expect(bucket.uploads.at(-1)).toEqual({ key: "small", parts: [2_500], state: "complete" });
    expect(COPY_PART_BYTES).toBe(64 * 1024 * 1024);
    expect(COPY_PARTS_AT_ONCE).toBe(4);
  });

  it("leaves the old object in place when a copy fails part way", async () => {
    const bucket = memoryBucket();
    bucket.objects.set("from", { bytes: bytes(2_500), customMetadata: {}, uploaded: new Date() });
    bucket.objects.set("to", { bytes: bytes(5), customMetadata: { savedAt: "kept" }, uploaded: new Date() });
    const loose = bucket as unknown as { get: (key: string, options?: { range?: { offset: number; length: number } }) => Promise<unknown> };
    const get = loose.get.bind(bucket);
    let reads = 0;
    loose.get = async (key, options) => { reads += 1; return reads === 2 ? null : get(key, options); };
    await expect(copyInParts(bucket, "from", "to", { savedAt: "new" }, 1_000)).rejects.toThrow("went away while it was read");
    expect(bucket.objects.get("to")).toMatchObject({ bytes: bytes(5), customMetadata: { savedAt: "kept" } });
    expect(bucket.uploads.at(-1)!.state).toBe("aborted");
    await expect(copyInParts(bucket, "missing", "to", {})).rejects.toThrow("no copy at missing");
  });
});
