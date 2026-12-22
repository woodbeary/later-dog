import type { PartSink } from "./box-save";

export const COPY_PART_BYTES = 64 * 1024 * 1024;
export const COPY_PARTS_AT_ONCE = 4;

export const incomingKey = (person: string, dog: string, writer: string): string => `box/${person}/profiles-incoming/${dog}.${writer}.tgz`;

export async function storeInParts<T>(bucket: R2Bucket, key: string, fill: (sink: PartSink) => Promise<T | string>): Promise<T | string> {
  let creating: Promise<R2MultipartUpload> | undefined;
  const parts: R2UploadedPart[] = [];
  const abort = async (): Promise<void> => {
    const upload = await creating?.catch(() => undefined);
    await upload?.abort().catch(() => undefined);
  };
  try {
    const filled = await fill(async (index, part) => {
      creating ??= bucket.createMultipartUpload(key);
      parts[index] = await (await creating).uploadPart(index + 1, part);
    });
    if (typeof filled === "string") {
      await abort();
      return filled;
    }
    if (!creating) return "nothing arrived to store";
    await (await creating).complete(parts);
    return filled;
  } catch (error) {
    await abort();
    throw error;
  }
}

export async function copyInParts(bucket: R2Bucket, from: string, to: string, customMetadata: Record<string, string>, partBytes = COPY_PART_BYTES, atOnce = COPY_PARTS_AT_ONCE): Promise<number> {
  const source = await bucket.head(from);
  if (!source) throw new Error(`no copy at ${from}`);
  if (source.size <= 0) throw new Error(`the copy at ${from} is empty`);
  const upload = await bucket.createMultipartUpload(to, { customMetadata });
  const count = Math.ceil(source.size / partBytes);
  const parts: R2UploadedPart[] = [];
  let next = 0;
  let stopped = false;
  const copyNext = async (): Promise<void> => {
    while (!stopped && next < count) {
      const index = next;
      next += 1;
      const offset = index * partBytes;
      const length = Math.min(partBytes, source.size - offset);
      const piece = await bucket.get(from, { range: { offset, length } });
      if (!piece) throw new Error(`the copy at ${from} went away while it was read`);
      const sized = new FixedLengthStream(length);
      const [part] = await Promise.all([upload.uploadPart(index + 1, sized.readable), piece.body.pipeTo(sized.writable)]);
      parts[index] = part;
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(Math.max(1, atOnce), count) }, () => copyNext().catch((error: unknown) => { stopped = true; throw error; })));
    await upload.complete(parts);
    return source.size;
  } catch (error) {
    stopped = true;
    await upload.abort().catch(() => undefined);
    throw error;
  }
}
