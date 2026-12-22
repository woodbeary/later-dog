import { describe, expect, it } from "vitest";
import { COPY_READ_TRIES, copyInRanges } from "../src/box-copy-stream";
import { memoryBucket } from "./memory-bucket";

const text = "a saved home, long enough to need several ranges";
const bytes = new TextEncoder().encode(text);

const held = async () => {
  const bucket = memoryBucket();
  await bucket.put("copy", text);
  return { bucket, kept: { size: bytes.length, etag: ((await bucket.head("copy")) as R2Object).etag } };
};
const all = async (stream: ReadableStream<Uint8Array>): Promise<string> => new Response(stream).text();
const cutShort = (after: number, then: "breaks" | "ends") =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes.slice(0, after));
      if (then === "ends") controller.close();
    },
    pull(controller) {
      controller.error(new Error("Network connection lost."));
    },
  });

describe("reading a saved copy onto a computer", () => {
  it("reads it in ranges, in order, whole", async () => {
    const { bucket, kept } = await held();
    expect(await all(copyInRanges(bucket, "copy", kept, 7))).toBe(text);
    expect(bucket.reads.map((read) => read.offset)).toEqual([0, 7, 14, 21, 28, 35, 42]);
  });

  it.each(["breaks", "ends"] as const)("carries on from the last byte that arrived when a download %s early", async (then) => {
    const { bucket, kept } = await held();
    const get = bucket.get.bind(bucket);
    let calls = 0;
    bucket.get = (async (key: string, options?: Parameters<typeof get>[1]) => {
      calls += 1;
      const found = await get(key, options);
      return calls === 2 ? { ...found!, body: cutShort(0, then) } : calls === 1 ? { ...found!, body: cutShort(5, then) } : found;
    }) as typeof bucket.get;
    expect(await all(copyInRanges(bucket, "copy", kept, 16))).toBe(text);
    expect(bucket.reads.map((read) => read.offset).slice(0, 3)).toEqual([0, 5, 5]);
  });

  it("gives up after nothing arrives several times running", async () => {
    const { bucket, kept } = await held();
    let calls = 0;
    bucket.get = (async () => {
      calls += 1;
      throw new Error("Network connection lost.");
    }) as typeof bucket.get;
    await expect(all(copyInRanges(bucket, "copy", kept, 16))).rejects.toThrow("Network connection lost.");
    expect(calls).toBe(COPY_READ_TRIES);
  });

  it("refuses to carry on from a copy that is no longer the one it began", async () => {
    const { bucket, kept } = await held();
    await expect(all(copyInRanges(bucket, "copy", { size: kept.size, etag: "another" }, 16))).rejects.toThrow("was replaced");
    await bucket.delete("copy");
    await expect(all(copyInRanges(bucket, "copy", kept, 16))).rejects.toThrow("was replaced");
  });
});
