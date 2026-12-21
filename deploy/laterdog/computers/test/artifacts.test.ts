import { afterEach, describe, expect, it, vi } from "vitest";
import { sha256Hex } from "../src/auth";
import {
  ARTIFACT_MAX_BYTES,
  ARTIFACT_PATH_MAX_CHARS,
  artifactKey,
  artifactPrefix,
  decodeArtifactDog,
  decodeArtifactRoutePath,
  normalizeArtifactPath,
  parseArtifactContentLength,
  parseArtifactListLimit,
  parseArtifactSha256,
  sanitizeArtifactContentType,
  validArtifactDog,
  validArtifactPerson,
} from "../src/artifacts";
import { artifactsRequest, artifactsRoute } from "../src/artifacts-routes";
import { ComputersApi } from "../src/index";
import { ORIGIN, OWNER_KEY, apiRequest, body, givePlan, startTrial, trialKey, world } from "./fakes";
import { workerStreams } from "./memory-bucket";

const cryptoModule = "node:crypto";
const childProcessModule = "node:child_process";
const fsModule = "node:fs";
const httpModule = "node:http";
const osModule = "node:os";
const pathModule = "node:path";
const processModule = "node:process";
const { createHash } = await import(cryptoModule);
const { spawn } = await import(childProcessModule);
const { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } = await import(fsModule);
const { createServer } = await import(httpModule);
const { tmpdir } = await import(osModule);
const { join } = await import(pathModule);
const { cwd, env: nodeEnv } = await import(processModule);

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(
      readonly ctx: unknown,
      readonly env: unknown,
    ) {}
  },
  WorkerEntrypoint: class {
    constructor(
      readonly ctx: unknown,
      readonly env: unknown,
    ) {}
  },
}));

const CLI_PATH = join(cwd(), "container/dog-bin/laterdog-artifacts");
const sha256Node = (data: Uint8Array | string): string => createHash("sha256").update(data).digest("hex");

interface StoredArtifact {
  bytes: Uint8Array;
  etag: string;
  httpMetadata?: R2HTTPMetadata;
  customMetadata: Record<string, string>;
  uploaded: Date;
}

function artifactBucket(initial = new Map<string, StoredArtifact>()) {
  const objects = initial;
  const multiparts: Array<{ key: string; parts: number[]; state: "open" | "complete" | "aborted" }> = [];
  let version = 0;

  const makeView = (key: string, stored: StoredArtifact) => ({
    key,
    version: "v1",
    size: stored.bytes.byteLength,
    etag: stored.etag,
    httpEtag: `"${stored.etag}"`,
    checksums: {},
    uploaded: stored.uploaded,
    httpMetadata: stored.httpMetadata,
    customMetadata: stored.customMetadata,
    storageClass: "Standard",
    writeHttpMetadata(headers: Headers) {
      if (stored.httpMetadata?.contentType) headers.set("content-type", stored.httpMetadata.contentType);
    },
  });

  const concatBytes = (chunks: Uint8Array[]) => {
    const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return out;
  };

  const bucket = {
    objects,
    multiparts,
    async head(key: string) {
      const stored = objects.get(key);
      return stored ? makeView(key, stored) : null;
    },
    async get(key: string) {
      const stored = objects.get(key);
      if (!stored) return null;
      return {
        ...makeView(key, stored),
        body: new Blob([stored.bytes]).stream() as ReadableStream<Uint8Array>,
        bodyUsed: false,
        arrayBuffer: async () => stored.bytes.buffer.slice(stored.bytes.byteOffset, stored.bytes.byteOffset + stored.bytes.byteLength),
        bytes: async () => new Uint8Array(stored.bytes),
        text: async () => new TextDecoder().decode(stored.bytes),
        json: async () => JSON.parse(new TextDecoder().decode(stored.bytes)),
        blob: async () => new Blob([stored.bytes]),
      };
    },
    async put(key: string, value: ReadableStream<Uint8Array> | Uint8Array | ArrayBuffer | string | null, options?: R2PutOptions) {
      const bytes = value === null
        ? new Uint8Array(0)
        : value instanceof Uint8Array
          ? new Uint8Array(value)
          : new Uint8Array(await new Response(value as BodyInit).arrayBuffer());
      if (typeof options?.sha256 === "string" && sha256Node(bytes) !== options.sha256.toLowerCase()) {
        throw new Error("R2 SHA-256 checksum mismatch");
      }
      version += 1;
      const etag = `etag-${version}-${sha256Node(bytes).slice(0, 12)}`;
      const stored: StoredArtifact = {
        bytes,
        etag,
        httpMetadata: options?.httpMetadata instanceof Headers ? undefined : options?.httpMetadata,
        customMetadata: { ...options?.customMetadata },
        uploaded: new Date(),
      };
      objects.set(key, stored);
      return makeView(key, stored);
    },
    async list(options: R2ListOptions = {}) {
      const prefix = options.prefix ?? "";
      const limit = options.limit ?? 1000;
      const all = [...objects.entries()]
        .filter(([key]) => key.startsWith(prefix))
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      const start = options.cursor ? Number(options.cursor) : 0;
      const slice = all.slice(start, start + limit);
      const truncated = start + slice.length < all.length;
      return {
        objects: slice.map(([key, stored]) => makeView(key, stored)),
        truncated,
        ...(truncated ? { cursor: String(start + slice.length) } : {}),
        delimitedPrefixes: [],
      };
    },
    async delete(keys: string | string[]) {
      for (const key of Array.isArray(keys) ? keys : [keys]) objects.delete(key);
    },
    async createMultipartUpload(key: string, options?: R2MultipartOptions) {
      const parts = new Map<number, Uint8Array>();
      const record = { key, parts: [] as number[], state: "open" as "open" | "complete" | "aborted" };
      multiparts.push(record);
      return {
        key,
        uploadId: `mp-${multiparts.length}`,
        async uploadPart(partNumber: number, value: ReadableStream<Uint8Array> | Uint8Array | ArrayBuffer | string) {
          if (record.state !== "open") throw new Error("Upload closed");
          const bytes = value instanceof Uint8Array ? new Uint8Array(value) : new Uint8Array(await new Response(value as BodyInit).arrayBuffer());
          parts.set(partNumber, bytes);
          record.parts.push(bytes.byteLength);
          return { partNumber, etag: `part-${partNumber}` };
        },
        async complete(completedParts: R2UploadedPart[]) {
          if (record.state !== "open") throw new Error("Upload closed");
          const ordered = completedParts.map((part) => parts.get(part.partNumber)!);
          const bytes = concatBytes(ordered);
          record.state = "complete";
          version += 1;
          const etag = `mp-etag-${version}-${sha256Node(bytes).slice(0, 12)}`;
          const stored: StoredArtifact = {
            bytes,
            etag,
            httpMetadata: options?.httpMetadata instanceof Headers ? undefined : options?.httpMetadata,
            customMetadata: { ...options?.customMetadata },
            uploaded: new Date(),
          };
          objects.set(key, stored);
          return makeView(key, stored);
        },
        async abort() {
          record.state = "aborted";
          parts.clear();
        },
      };
    },
  };
  return bucket as typeof bucket & R2Bucket;
}

const streamOf = (chunks: Array<Uint8Array | string>): ReadableStream<Uint8Array> =>
  new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk);
      }
      controller.close();
    },
  });

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("artifact path and identifier security", () => {
  it("validates dog ids, person namespaces, and relative artifact paths strictly", () => {
    expect(validArtifactDog("729b4947-cfec-4e50-aadb-994826aa47a3")).toBe(true);
    expect(validArtifactDog("dog_01")).toBe(true);
    expect(validArtifactDog("a".repeat(64))).toBe(true);
    expect(validArtifactDog("a".repeat(65))).toBe(false);
    expect(validArtifactDog("")).toBe(false);
    expect(validArtifactDog("../other")).toBe(false);
    expect(validArtifactDog("dog/sub")).toBe(false);
    expect(validArtifactDog("dog.1")).toBe(false);
    expect(validArtifactDog("dog 1")).toBe(false);

    expect(validArtifactPerson("registry")).toBe(true);
    expect(validArtifactPerson("trial:abc_123-xyz")).toBe(true);
    expect(validArtifactPerson("../escape")).toBe(false);
    expect(validArtifactPerson("a/b")).toBe(false);

    expect(normalizeArtifactPath("video.mp4")).toEqual({ ok: true, value: "video.mp4" });
    expect(normalizeArtifactPath("exports/2026/recording (1).mov")).toEqual({ ok: true, value: "exports/2026/recording (1).mov" });
    expect(normalizeArtifactPath("a".repeat(ARTIFACT_PATH_MAX_CHARS))).toEqual({ ok: true, value: "a".repeat(ARTIFACT_PATH_MAX_CHARS) });

    for (const bad of [
      "",
      "/",
      "/etc/passwd",
      "exports/",
      "a//b",
      ".",
      "..",
      "./a",
      "../a",
      "a/../b",
      "a/./b",
      "a/..",
      "a/.",
      "a\\b",
      "..\\secret",
      "a\0b",
      "a\nb",
      "a\rb",
      "a\x1fb",
      "a\x7fb",
      "a".repeat(ARTIFACT_PATH_MAX_CHARS + 1),
    ]) {
      expect(normalizeArtifactPath(bad).ok, JSON.stringify(bad)).toBe(false);
    }

    expect(artifactPrefix("registry", "dog-1")).toBe("artifacts/registry/dog-1/");
    expect(artifactKey("trial:t1", "dog-1", "media/clip.mp4")).toBe("artifacts/trial:t1/dog-1/media/clip.mp4");
    expect(() => artifactKey("../bad", "dog-1", "a.bin")).toThrow();
    expect(() => artifactKey("registry", "bad/dog", "a.bin")).toThrow();
    expect(() => artifactKey("registry", "dog-1", "../escape")).toThrow();
  });

  it("blocks encoded slashes, encoded dots, NUL bytes, and malformed percent-encoding in routes", () => {
    expect(decodeArtifactDog("dog-1")).toEqual({ ok: true, value: "dog-1" });
    expect(decodeArtifactDog("dog%2fother").ok).toBe(false);
    expect(decodeArtifactDog("dog%5cother").ok).toBe(false);
    expect(decodeArtifactDog("dog%00x").ok).toBe(false);
    expect(decodeArtifactDog("%E0%A4%A").ok).toBe(false);

    expect(decodeArtifactRoutePath("exports/clip%201.mp4")).toEqual({ ok: true, value: "exports/clip 1.mp4" });
    for (const raw of [
      "",
      "/leading",
      "trailing/",
      "a//b",
      "../secret",
      "%2e%2e/secret",
      "%2E%2E/secret",
      "a/%2e%2e/b",
      "a/%2e/b",
      "a%2fb",
      "a%2Fb",
      "a%5cb",
      "a%5Cb",
      "a%00b",
      "%ZZ",
    ]) {
      expect(decodeArtifactRoutePath(raw).ok, raw).toBe(false);
    }
  });

  it("validates headers and query parameters cleanly", () => {
    expect(parseArtifactSha256(null)).toEqual({ ok: true, value: undefined });
    expect(parseArtifactSha256("A".repeat(64))).toEqual({ ok: true, value: "a".repeat(64) });
    expect(parseArtifactSha256("not-a-hash").ok).toBe(false);

    expect(sanitizeArtifactContentType(null)).toBe("application/octet-stream");
    expect(sanitizeArtifactContentType("video/mp4")).toBe("video/mp4");
    expect(sanitizeArtifactContentType("text/csv; charset=utf-8")).toBe("text/csv; charset=utf-8");
    expect(sanitizeArtifactContentType("text/plain\r\nx-injected: 1")).toBe("application/octet-stream");
    expect(sanitizeArtifactContentType("not a mime")).toBe("application/octet-stream");

    expect(parseArtifactContentLength(null)).toEqual({ ok: true, value: undefined });
    expect(parseArtifactContentLength("0")).toEqual({ ok: true, value: 0 });
    expect(parseArtifactContentLength(String(ARTIFACT_MAX_BYTES))).toEqual({ ok: true, value: ARTIFACT_MAX_BYTES });
    expect(parseArtifactContentLength(String(ARTIFACT_MAX_BYTES + 1))).toMatchObject({ ok: false, refusal: { status: 413, code: "artifact_too_large" } });
    expect(parseArtifactContentLength("-1")).toMatchObject({ ok: false, refusal: { status: 400 } });
    expect(parseArtifactContentLength("abc")).toMatchObject({ ok: false, refusal: { status: 400 } });

    expect(parseArtifactListLimit(null)).toBe(100);
    expect(parseArtifactListLimit("0")).toBe(100);
    expect(parseArtifactListLimit("25")).toBe(25);
    expect(parseArtifactListLimit("99999")).toBe(1000);
  });
});

describe("artifacts routing and streaming R2 endpoints", () => {
  it("matches collection and object routes and rejects unsupported methods", () => {
    expect(artifactsRoute("GET", "/v1/artifacts")).toBeUndefined();
    expect(artifactsRoute("GET", "/v1/artifacts/")).toBeUndefined();
    expect(artifactsRoute("GET", "/v1/computers")).toBeUndefined();
    expect(artifactsRoute("GET", "/v1/artifacts/dog-1")).toEqual({ op: "list", dog: "dog-1" });
    expect(artifactsRoute("POST", "/v1/artifacts/dog-1")).toEqual({ op: "method_not_allowed", allow: ["GET"] });
    expect(artifactsRoute("PUT", "/v1/artifacts/dog-1/media/out.mp4")).toEqual({ op: "put", dog: "dog-1", path: "media/out.mp4" });
    expect(artifactsRoute("GET", "/v1/artifacts/dog-1/media/out.mp4")).toEqual({ op: "get", dog: "dog-1", path: "media/out.mp4" });
    expect(artifactsRoute("HEAD", "/v1/artifacts/dog-1/media/out.mp4")).toEqual({ op: "head", dog: "dog-1", path: "media/out.mp4" });
    expect(artifactsRoute("DELETE", "/v1/artifacts/dog-1/media/out.mp4")).toEqual({ op: "delete", dog: "dog-1", path: "media/out.mp4" });
    expect(artifactsRoute("POST", "/v1/artifacts/dog-1/media/out.mp4")).toEqual({ op: "method_not_allowed", allow: ["GET", "HEAD", "PUT", "DELETE"] });
    expect(artifactsRoute("GET", "/v1/artifacts/dog-1/")).toMatchObject({ op: "invalid", refusal: { status: 400, code: "invalid_artifact_path" } });
    expect(artifactsRoute("GET", "/v1/artifacts/dog-1/%2e%2e/dog-2/secret")).toMatchObject({ op: "invalid", refusal: { status: 400, code: "invalid_artifact_path" } });
  });

  it("handles full PUT, LIST, HEAD, GET, DELETE lifecycle with known Content-Length and FixedLengthStream", async () => {
    workerStreams();
    const bucket = artifactBucket();
    const owner = { person: "registry", trial: false };
    const payload = new TextEncoder().encode("cold-archive-binary-bytes-0123456789");
    const digest = sha256Node(payload);

    const putRes = await artifactsRequest(
      artifactsRoute("PUT", "/v1/artifacts/dog-1/exports/archive.tar.gz")!,
      new Request(`${ORIGIN}/v1/artifacts/dog-1/exports/archive.tar.gz`, {
        method: "PUT",
        headers: {
          "content-type": "application/gzip",
          "content-length": String(payload.byteLength),
          "x-laterdog-sha256": digest,
        },
        body: streamOf([payload.subarray(0, 10), payload.subarray(10)]),
        duplex: "half",
      } as RequestInit),
      { bucket },
      owner,
    );
    expect(putRes.status).toBe(201);
    const putJson = await putRes.json() as { dog: string; path: string; bytes: number; etag: string; contentType: string; sha256: string };
    expect(putJson).toMatchObject({
      dog: "dog-1",
      path: "exports/archive.tar.gz",
      bytes: payload.byteLength,
      contentType: "application/gzip",
      sha256: digest,
    });
    expect(putJson.etag.length).toBeGreaterThan(0);
    expect(bucket.objects.has("artifacts/registry/dog-1/exports/archive.tar.gz")).toBe(true);

    const headRes = await artifactsRequest(
      artifactsRoute("HEAD", "/v1/artifacts/dog-1/exports/archive.tar.gz")!,
      new Request(`${ORIGIN}/v1/artifacts/dog-1/exports/archive.tar.gz`, { method: "HEAD" }),
      { bucket },
      owner,
    );
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("content-type")).toBe("application/gzip");
    expect(headRes.headers.get("content-length")).toBe(String(payload.byteLength));
    expect(headRes.headers.get("cache-control")).toBe("no-store");
    expect(headRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(headRes.headers.get("etag")).toBe(`"${putJson.etag}"`);
    expect(headRes.headers.get("x-laterdog-sha256")).toBe(digest);
    expect((await headRes.arrayBuffer()).byteLength).toBe(0);

    const getRes = await artifactsRequest(
      artifactsRoute("GET", "/v1/artifacts/dog-1/exports/archive.tar.gz")!,
      new Request(`${ORIGIN}/v1/artifacts/dog-1/exports/archive.tar.gz`),
      { bucket },
      owner,
    );
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get("cache-control")).toBe("no-store");
    expect(new Uint8Array(await getRes.arrayBuffer())).toEqual(payload);

    const listRes = await artifactsRequest(
      artifactsRoute("GET", "/v1/artifacts/dog-1")!,
      new Request(`${ORIGIN}/v1/artifacts/dog-1`),
      { bucket },
      owner,
    );
    expect(listRes.status).toBe(200);
    expect(await listRes.json()).toEqual({
      dog: "dog-1",
      objects: [{
        path: "exports/archive.tar.gz",
        bytes: payload.byteLength,
        uploadedAt: expect.any(String),
        etag: putJson.etag,
        contentType: "application/gzip",
        sha256: digest,
      }],
      totalBytes: payload.byteLength,
      truncated: false,
    });

    const delRes = await artifactsRequest(
      artifactsRoute("DELETE", "/v1/artifacts/dog-1/exports/archive.tar.gz")!,
      new Request(`${ORIGIN}/v1/artifacts/dog-1/exports/archive.tar.gz`, { method: "DELETE" }),
      { bucket },
      owner,
    );
    expect(delRes.status).toBe(200);
    expect(await delRes.json()).toEqual({ deleted: true, dog: "dog-1", path: "exports/archive.tar.gz" });

    const missingGet = await artifactsRequest(
      artifactsRoute("GET", "/v1/artifacts/dog-1/exports/archive.tar.gz")!,
      new Request(`${ORIGIN}/v1/artifacts/dog-1/exports/archive.tar.gz`),
      { bucket },
      owner,
    );
    expect(missingGet.status).toBe(404);
    const missingHead = await artifactsRequest(
      artifactsRoute("HEAD", "/v1/artifacts/dog-1/exports/archive.tar.gz")!,
      new Request(`${ORIGIN}/v1/artifacts/dog-1/exports/archive.tar.gz`, { method: "HEAD" }),
      { bucket },
      owner,
    );
    expect(missingHead.status).toBe(404);
  });

  it("streams chunked uploads across multipart parts and enforces size and SHA-256 guards cleanly", async () => {
    workerStreams();
    const bucket = artifactBucket();
    const owner = { person: "registry", trial: false };

    const chunkA = new Uint8Array(64).fill(0x41);
    const chunkB = new Uint8Array(64).fill(0x42);
    const chunkC = new Uint8Array(30).fill(0x43);
    const combined = new Uint8Array(158);
    combined.set(chunkA, 0);
    combined.set(chunkB, 64);
    combined.set(chunkC, 128);
    const digest = sha256Node(combined);

    const mpPut = await artifactsRequest(
      artifactsRoute("PUT", "/v1/artifacts/dog-1/video/parted.bin")!,
      new Request(`${ORIGIN}/v1/artifacts/dog-1/video/parted.bin`, {
        method: "PUT",
        headers: { "content-type": "application/octet-stream", "x-laterdog-sha256": digest },
        body: streamOf([chunkA, chunkB, chunkC]),
        duplex: "half",
      } as RequestInit),
      { bucket, maxBytes: 256, partBytes: 64 },
      owner,
    );
    expect(mpPut.status).toBe(201);
    expect(await mpPut.json()).toMatchObject({ bytes: 158, sha256: digest });
    expect(bucket.multiparts).toHaveLength(1);
    expect(bucket.multiparts[0]).toMatchObject({ state: "complete", parts: [64, 64, 30] });

    const tooLargeChunked = await artifactsRequest(
      artifactsRoute("PUT", "/v1/artifacts/dog-1/video/too-big.bin")!,
      new Request(`${ORIGIN}/v1/artifacts/dog-1/video/too-big.bin`, {
        method: "PUT",
        body: streamOf([new Uint8Array(100), new Uint8Array(100), new Uint8Array(100)]),
        duplex: "half",
      } as RequestInit),
      { bucket, maxBytes: 256, partBytes: 64 },
      owner,
    );
    expect(tooLargeChunked.status).toBe(413);
    expect((await tooLargeChunked.json() as { error: { code: string } }).error.code).toBe("artifact_too_large");
    expect(bucket.multiparts[1]?.state).toBe("aborted");
    expect(bucket.objects.has("artifacts/registry/dog-1/video/too-big.bin")).toBe(false);

    const badSha = await artifactsRequest(
      artifactsRoute("PUT", "/v1/artifacts/dog-1/video/bad-sha.bin")!,
      new Request(`${ORIGIN}/v1/artifacts/dog-1/video/bad-sha.bin`, {
        method: "PUT",
        headers: { "x-laterdog-sha256": "0".repeat(64) },
        body: streamOf([chunkA, chunkB]),
        duplex: "half",
      } as RequestInit),
      { bucket, maxBytes: 256, partBytes: 64 },
      owner,
    );
    expect(badSha.status).toBe(400);
    expect((await badSha.json() as { error: { code: string } }).error.code).toBe("sha256_mismatch");
    expect(bucket.objects.has("artifacts/registry/dog-1/video/bad-sha.bin")).toBe(false);

    const declaredTooLarge = await artifactsRequest(
      artifactsRoute("PUT", "/v1/artifacts/dog-1/video/huge.bin")!,
      new Request(`${ORIGIN}/v1/artifacts/dog-1/video/huge.bin`, {
        method: "PUT",
        headers: { "content-length": "500" },
        body: streamOf(["hi"]),
        duplex: "half",
      } as RequestInit),
      { bucket, maxBytes: 256 },
      owner,
    );
    expect(declaredTooLarge.status).toBe(413);

    const shortBody = await artifactsRequest(
      artifactsRoute("PUT", "/v1/artifacts/dog-1/video/short.bin")!,
      new Request(`${ORIGIN}/v1/artifacts/dog-1/video/short.bin`, {
        method: "PUT",
        headers: { "content-length": "20" },
        body: streamOf(["short"]),
        duplex: "half",
      } as RequestInit),
      { bucket, maxBytes: 256 },
      owner,
    );
    expect(shortBody.status).toBe(400);
    expect((await shortBody.json() as { error: { code: string } }).error.code).toBe("content_length_mismatch");
    expect(bucket.objects.has("artifacts/registry/dog-1/video/short.bin")).toBe(false);
  });

  it("supports cursor pagination, prefix filtering, zero-byte files, and reports missing storage cleanly", async () => {
    const bucket = artifactBucket();
    const owner = { person: "registry", trial: false };
    for (const [path, data] of [["a/1.txt", "11"], ["a/2.txt", "222"], ["b/3.txt", ""]]) {
      const res = await artifactsRequest(
        artifactsRoute("PUT", `/v1/artifacts/dog-1/${path}`)!,
        new Request(`${ORIGIN}/v1/artifacts/dog-1/${path}`, {
          method: "PUT",
          headers: { "content-length": String(data.length), "content-type": "text/plain" },
          body: data,
        }),
        { bucket },
        owner,
      );
      expect(res.status).toBe(201);
    }

    const page1 = await (await artifactsRequest(
      artifactsRoute("GET", "/v1/artifacts/dog-1")!,
      new Request(`${ORIGIN}/v1/artifacts/dog-1?limit=2`),
      { bucket },
      owner,
    )).json() as { objects: Array<{ path: string }>; truncated: boolean; cursor?: string; totalBytes: number };
    expect(page1.objects.map((o) => o.path)).toEqual(["a/1.txt", "a/2.txt"]);
    expect(page1.truncated).toBe(true);
    expect(page1.cursor).toBe("2");
    expect(page1.totalBytes).toBe(5);

    const page2 = await (await artifactsRequest(
      artifactsRoute("GET", "/v1/artifacts/dog-1")!,
      new Request(`${ORIGIN}/v1/artifacts/dog-1?limit=2&cursor=${page1.cursor}`),
      { bucket },
      owner,
    )).json() as { objects: Array<{ path: string }>; truncated: boolean };
    expect(page2.objects.map((o) => o.path)).toEqual(["b/3.txt"]);
    expect(page2.truncated).toBe(false);

    const filtered = await (await artifactsRequest(
      artifactsRoute("GET", "/v1/artifacts/dog-1")!,
      new Request(`${ORIGIN}/v1/artifacts/dog-1?prefix=a`),
      { bucket },
      owner,
    )).json() as { objects: Array<{ path: string }> };
    expect(filtered.objects.map((o) => o.path)).toEqual(["a/1.txt", "a/2.txt"]);

    const badPrefix = await artifactsRequest(
      artifactsRoute("GET", "/v1/artifacts/dog-1")!,
      new Request(`${ORIGIN}/v1/artifacts/dog-1?prefix=../other`),
      { bucket },
      owner,
    );
    expect(badPrefix.status).toBe(400);

    const unavailable = await artifactsRequest(
      artifactsRoute("GET", "/v1/artifacts/dog-1")!,
      new Request(`${ORIGIN}/v1/artifacts/dog-1`),
      { bucket: undefined },
      owner,
    );
    expect(unavailable.status).toBe(503);
  });
});

describe("Worker entrypoint authentication and multi-tenant isolation for /v1/artifacts", () => {
  it("enforces auth, trial refusal, paid/home/owner access, and strict per-person & per-dog isolation", async () => {
    const w = await world();
    const bucket = artifactBucket();
    w.env.BOX_STATE = bucket;

    const unauth = await w.fetch(new Request(`${ORIGIN}/v1/artifacts/dog-1`));
    expect(unauth.status).toBe(401);

    const browserOrigin = await w.fetch(new Request(`${ORIGIN}/v1/artifacts/dog-1`, {
      headers: { authorization: `Bearer ${OWNER_KEY}`, origin: "https://evil.example" },
    }));
    expect(browserOrigin.status).toBe(403);

    const freeKey = trialKey("f");
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      const token = new URLSearchParams(String(init?.body ?? "")).get("response") ?? "";
      return Response.json({ success: true, hostname: "computers.example", action: "trial", cdata: token.slice("pass:".length) });
    }));
    expect((await startTrial(w, freeKey)).status).toBe(200);
    const trialRefused = await w.fetch(apiRequest("GET", "/v1/artifacts/dog-1", freeKey));
    expect(trialRefused.status).toBe(403);
    expect((await body(trialRefused)).error.code).toBe("artifacts_not_in_trial");

    const ownerPut = await w.fetch(new Request(`${ORIGIN}/v1/artifacts/dog-1/secret.bin`, {
      method: "PUT",
      headers: { authorization: `Bearer ${OWNER_KEY}`, "content-type": "application/octet-stream", "content-length": "11" },
      body: "owner-bytes",
    }));
    expect(ownerPut.status).toBe(201);

    const paidKey = trialKey("p");
    expect((await startTrial(w, paidKey, "203.0.113.8")).status).toBe(200);
    await givePlan(w, paidKey);
    const paidList = await w.fetch(apiRequest("GET", "/v1/artifacts/dog-1", paidKey));
    expect(paidList.status).toBe(200);
    expect((await body(paidList)).objects).toEqual([]);
    expect((await w.fetch(apiRequest("GET", "/v1/artifacts/dog-1/secret.bin", paidKey))).status).toBe(404);

    const paidPut = await w.fetch(new Request(`${ORIGIN}/v1/artifacts/dog-1/secret.bin`, {
      method: "PUT",
      headers: { authorization: `Bearer ${paidKey}`, "content-type": "text/plain", "content-length": "10" },
      body: "paid-bytes",
    }));
    expect(paidPut.status).toBe(201);

    const ownerRead = await w.fetch(apiRequest("GET", "/v1/artifacts/dog-1/secret.bin", OWNER_KEY));
    expect(await ownerRead.text()).toBe("owner-bytes");
    const paidRead = await w.fetch(apiRequest("GET", "/v1/artifacts/dog-1/secret.bin", paidKey));
    expect(await paidRead.text()).toBe("paid-bytes");

    expect((await w.fetch(apiRequest("GET", "/v1/artifacts/dog-2/secret.bin", OWNER_KEY))).status).toBe(404);
    for (const badPath of [
      "/v1/artifacts/dog-2/%2e%2e%2fdog-1/secret.bin",
      "/v1/artifacts/dog-2/..%2fdog-1/secret.bin",
      "/v1/artifacts/dog-2/a%5cb",
      "/v1/artifacts/dog-2/secret%00.bin",
      "/v1/artifacts/dog-2/a//b",
      "/v1/artifacts/dog-2/",
    ]) {
      expect((await w.fetch(apiRequest("GET", badPath, OWNER_KEY))).status, badPath).toBe(400);
    }
    expect((await w.fetch(apiRequest("GET", "/v1/artifacts/dog-2/%2e%2e/dog-1/secret.bin", paidKey))).status).toBe(200);
    expect(await (await w.fetch(apiRequest("GET", "/v1/artifacts/dog-2/%2e%2e/dog-1/secret.bin", paidKey))).text()).toBe("paid-bytes");

    const binding = new ComputersApi({} as ExecutionContext, w.env as unknown as Env);
    const homeKey = trialKey("h");
    expect((await binding.fetch(new Request(`${ORIGIN}/v1/homes/grant`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ claim: await sha256Hex(homeKey) }),
    }))).status).toBe(201);
    const homeList = await w.fetch(apiRequest("GET", "/v1/artifacts/dog-1", homeKey));
    expect(homeList.status).toBe(200);
    expect((await body(homeList)).objects).toEqual([]);

    const bindingList = await binding.fetch(new Request(`${ORIGIN}/v1/artifacts/dog-1`));
    expect(bindingList.status).toBe(200);
    expect((await body(bindingList)).objects.map((entry: { path: string }) => entry.path)).toEqual(["secret.bin"]);
  });
});

describe("laterdog-artifacts container CLI helper", () => {
  it("is executable, prints honest cold-blob policy without leaking keys, and round-trips put/list/head/get/rm", async () => {
    const mode = statSync(CLI_PATH).mode;
    expect(mode & 0o111).toBeGreaterThan(0);

    const bucket = artifactBucket();
    const token = "ldc_cli_test_token_000000000000000000000";
    const server = createServer(async (req: { url?: string; method?: string; headers: Record<string, string | string[] | undefined>; [Symbol.asyncIterator](): AsyncIterator<Uint8Array> }, res: { writeHead(status: number, headers: Record<string, string>): { end(body?: Uint8Array | string): void }; end(body?: Uint8Array | string): void }) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.headers.authorization !== `Bearer ${token}`) {
        res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: { code: "unauthorized", message: "bad key" } }));
        return;
      }
      const matched = artifactsRoute(req.method ?? "GET", url.pathname);
      if (!matched) {
        res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: { code: "not_found", message: "nope" } }));
        return;
      }
      const chunks: Uint8Array[] = [];
      for await (const chunk of req) chunks.push(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk));
      const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
      const rawBody = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        rawBody.set(chunk, offset);
        offset += chunk.byteLength;
      }
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === "string") headers.set(k, v);
      }
      const hasBody = req.method === "PUT" || req.method === "POST";
      const response = await artifactsRequest(
        matched,
        new Request(url.toString(), { method: req.method, headers, ...(hasBody ? { body: rawBody } : {}) }),
        { bucket },
        { person: "registry", trial: false },
      );
      const outHeaders: Record<string, string> = {};
      response.headers.forEach((value, key) => { outHeaders[key] = value; });
      res.writeHead(response.status, outHeaders);
      res.end(new Uint8Array(await response.arrayBuffer()));
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const workDir = mkdtempSync(join(tmpdir(), "laterdog-artifacts-cli-"));

    try {
      const env = {
        ...nodeEnv,
        LATERDOG_COMPUTERS_API: `http://127.0.0.1:${port}/v1`,
        LATERDOG_COMPUTERS_KEY: token,
        LATERDOG_DOG_ID: "dog-cli-1",
      };
      const runCli = (args: string[], extraEnv: Record<string, string> = {}, baseEnv: Record<string, string | undefined> = env) =>
        new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
          const child = spawn(CLI_PATH, args, { env: { ...baseEnv, ...extraEnv }, stdio: ["ignore", "pipe", "pipe"] });
          let stdout = "";
          let stderr = "";
          child.stdout.on("data", (chunk: unknown) => { stdout += String(chunk); });
          child.stderr.on("data", (chunk: unknown) => { stderr += String(chunk); });
          child.on("error", reject);
          child.on("close", (status: number | null) => resolve({ status, stdout, stderr }));
        });

      const info = await runCli(["info"]);
      expect(info.status).toBe(0);
      expect(info.stdout).toContain("zero R2 credentials");
      expect(info.stdout).toContain(".git");
      expect(info.stdout).toContain("node_modules");
      expect(info.stdout).toContain("SQLite");
      expect(info.stdout).not.toContain(token);

      const sourceFile = join(workDir, "sample.bin");
      const sampleBytes = new Uint8Array([0, 1, 2, 255, 10, 13, 65, 66, 67]);
      writeFileSync(sourceFile, sampleBytes);

      const badTraversal = await runCli(["put", sourceFile, "../escape.bin"]);
      expect(badTraversal.status).not.toBe(0);
      expect(badTraversal.stderr).toContain("dot traversal");

      const put = await runCli(["put", sourceFile, "exports/clip 1.bin"], { LATERDOG_ARTIFACT_CONTENT_TYPE: "application/octet-stream" });
      expect(put.status, put.stderr).toBe(0);
      expect(JSON.parse(put.stdout)).toMatchObject({
        dog: "dog-cli-1",
        path: "exports/clip 1.bin",
        bytes: sampleBytes.length,
        sha256: sha256Node(sampleBytes),
      });

      const hotWarn = await runCli(["put", sourceFile, ".git/config"]);
      expect(hotWarn.status).toBe(0);
      expect(hotWarn.stderr).toContain("NEVER for .git, node_modules, or SQLite");

      const listed = await runCli(["list", "--prefix", "exports"]);
      expect(listed.status, listed.stderr).toBe(0);
      expect(JSON.parse(listed.stdout)).toMatchObject({
        dog: "dog-cli-1",
        objects: [{ path: "exports/clip 1.bin", bytes: sampleBytes.length }],
        totalBytes: sampleBytes.length,
      });

      const head = await runCli(["head", "exports/clip 1.bin"]);
      expect(head.status, head.stderr).toBe(0);
      expect(head.stdout.toLowerCase()).toContain(`content-length: ${sampleBytes.length}`);

      const destFile = join(workDir, "nested", "downloaded.bin");
      const get = await runCli(["get", "exports/clip 1.bin", destFile]);
      expect(get.status, get.stderr).toBe(0);
      expect(new Uint8Array(readFileSync(destFile))).toEqual(sampleBytes);

      const missingTarget = join(workDir, "keep-me.txt");
      writeFileSync(missingTarget, "intact");
      const missingGet = await runCli(["get", "exports/does-not-exist.bin", missingTarget]);
      expect(missingGet.status).not.toBe(0);
      expect(readFileSync(missingTarget, "utf8")).toBe("intact");

      const keyFile = join(workDir, "computers-key");
      writeFileSync(keyFile, `${token}\n`, { mode: 0o600 });
      const rm = await runCli(
        ["rm", "exports/clip 1.bin"],
        {},
        { ...nodeEnv, LATERDOG_COMPUTERS_API: `http://127.0.0.1:${port}`, LATERDOG_COMPUTERS_KEY_FILE: keyFile, LATERDOG_DOG_ID: "dog-cli-1" },
      );
      expect(rm.status, rm.stderr).toBe(0);
      expect(JSON.parse(rm.stdout)).toEqual({ deleted: true, dog: "dog-cli-1", path: "exports/clip 1.bin" });
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(workDir, { recursive: true, force: true });
    }
  });
});
