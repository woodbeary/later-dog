export type Stored = { bytes: Uint8Array; customMetadata: Record<string, string>; uploaded: Date };
export interface Upload { key: string; parts: number[]; state: "open" | "complete" | "aborted" }

const joined = (pieces: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(pieces.reduce((sum, piece) => sum + piece.length, 0));
  let at = 0;
  for (const piece of pieces) { out.set(piece, at); at += piece.length; }
  return out;
};

export function memoryBucket(objects = new Map<string, Stored>()) {
  const view = (key: string, stored: Stored) => ({ key, size: stored.bytes.length, customMetadata: stored.customMetadata, uploaded: stored.uploaded });
  const uploads: Upload[] = [];
  const reads: Array<{ key: string; offset: number; length: number }> = [];
  const bucket = {
    objects,
    uploads,
    reads,
    async head(key: string) { const stored = objects.get(key); return stored ? view(key, stored) : null; },
    async get(key: string, options?: { range?: { offset: number; length: number } }) {
      const stored = objects.get(key);
      if (!stored) return null;
      const range = options?.range;
      if (range) reads.push({ key, ...range });
      return { ...view(key, stored), body: new Blob([range ? stored.bytes.slice(range.offset, range.offset + range.length) : stored.bytes]).stream() as ReadableStream<Uint8Array> };
    },
    async put(key: string, body: ReadableStream<Uint8Array> | string, options?: { customMetadata?: Record<string, string> }) {
      objects.set(key, { bytes: new Uint8Array(await new Response(body).arrayBuffer()), customMetadata: options?.customMetadata ?? {}, uploaded: new Date() });
    },
    async list({ prefix }: { prefix: string }) { return { objects: [...objects.entries()].filter(([key]) => key.startsWith(prefix)).map(([key, stored]) => view(key, stored)) }; },
    async delete(key: string) { objects.delete(key); },
    async createMultipartUpload(key: string, options?: { customMetadata?: Record<string, string> }) {
      const pieces = new Map<number, Uint8Array>();
      const upload: Upload = { key, parts: [], state: "open" };
      uploads.push(upload);
      return {
        key,
        uploadId: `upload-${uploads.length}`,
        async uploadPart(partNumber: number, value: ReadableStream<Uint8Array> | Uint8Array) {
          if (upload.state !== "open") throw new Error("The upload is closed.");
          const bytes = new Uint8Array(await new Response(value as BodyInit).arrayBuffer());
          pieces.set(partNumber, bytes);
          upload.parts.push(bytes.length);
          return { partNumber, etag: `etag-${partNumber}` };
        },
        async complete(parts: Array<{ partNumber: number }>) {
          if (upload.state !== "open") throw new Error("The upload is closed.");
          const ordered = parts.map((part) => pieces.get(part.partNumber)!);
          if (ordered.some((piece) => !piece) || parts.some((part, index) => part.partNumber !== index + 1)) throw new Error("The parts are not in order.");
          if (ordered.slice(0, -1).some((piece) => piece.length !== ordered[0]!.length)) throw new Error("All parts but the last must have the same length.");
          upload.state = "complete";
          objects.set(key, { bytes: joined(ordered), customMetadata: options?.customMetadata ?? {}, uploaded: new Date() });
          return view(key, objects.get(key)!);
        },
        async abort() { upload.state = "aborted"; pieces.clear(); },
      };
    },
  };
  return bucket as typeof bucket & R2Bucket;
}

export function workerStreams(): void {
  const scope = globalThis as unknown as { FixedLengthStream?: unknown; crypto: { DigestStream?: unknown; subtle: SubtleCrypto } };
  scope.FixedLengthStream ??= class extends TransformStream<Uint8Array, Uint8Array> {
    constructor(length: number) {
      let seen = 0;
      super({
        transform(chunk, controller) { seen += chunk.length; controller.enqueue(chunk); },
        flush() { if (seen !== length) throw new Error(`The stream held ${seen} bytes, not the ${length} it promised.`); },
      });
    }
  };
  scope.crypto.DigestStream ??= class extends WritableStream<Uint8Array> {
    digest: Promise<ArrayBuffer>;
    constructor() {
      const chunks: Uint8Array[] = [];
      let done!: (value: ArrayBuffer) => void;
      const digest = new Promise<ArrayBuffer>((resolve) => { done = resolve; });
      super({ write(chunk) { chunks.push(new Uint8Array(chunk)); }, async close() { done(await scope.crypto.subtle.digest("SHA-256", joined(chunks))); } });
      this.digest = digest;
    }
  };
}
