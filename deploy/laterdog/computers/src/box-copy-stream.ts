export const COPY_RANGE_BYTES = 128 * 1024 * 1024;
export const COPY_READ_TRIES = 4;

export interface KeptCopy { size: number; etag: string }

export function copyInRanges(bucket: R2Bucket, key: string, kept: KeptCopy, rangeBytes = COPY_RANGE_BYTES): ReadableStream<Uint8Array> {
  let sent = 0;
  let empty = 0;
  let fromRange = 0;
  let range: ReadableStreamDefaultReader<Uint8Array> | undefined;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      while (sent < kept.size) {
        try {
          if (!range) {
            const found = await bucket.get(key, { range: { offset: sent, length: Math.min(rangeBytes, kept.size - sent) } });
            if (!found || found.etag !== kept.etag) {
              await found?.body.cancel();
              controller.error(new Error("the saved copy was replaced while it was read"));
              return;
            }
            fromRange = 0;
            range = found.body.getReader();
          }
          const read = await range.read();
          if (!read.done) {
            sent += read.value.byteLength;
            fromRange += read.value.byteLength;
            empty = 0;
            controller.enqueue(read.value);
            return;
          }
          range = undefined;
          if (fromRange === 0 && ++empty >= COPY_READ_TRIES) {
            controller.error(new Error("the saved copy stopped arriving"));
            return;
          }
        } catch (error) {
          range = undefined;
          if (++empty >= COPY_READ_TRIES) {
            controller.error(error);
            return;
          }
        }
      }
      controller.close();
    },
    async cancel() {
      await range?.cancel();
    },
  });
}
