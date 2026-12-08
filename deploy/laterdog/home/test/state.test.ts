import { describe, expect, it } from "vitest";
import { ARCHIVE_UPLOAD_MAX_BYTES, HELD_BY_LOCK_TEXT, authorizedState, forgetHomeState, handleState, stateKey, stateOwner, type StateBucket } from "../src/state.ts";

const CONTAINER = "a".repeat(64);

function memoryBucket(): StateBucket & { objects: Map<string, ArrayBuffer> } {
  const objects = new Map<string, ArrayBuffer>();
  return {
    objects,
    async head(key) {
      return objects.has(key) ? {} : null;
    },
    async get(key) {
      const value = objects.get(key);
      return value ? { body: new Response(value).body as ReadableStream, httpEtag: '"etag"' } : null;
    },
    async put(key, value) {
      objects.set(key, value);
      return {};
    },
    async delete(keys) {
      for (const key of Array.isArray(keys) ? keys : [keys]) objects.delete(key);
    },
    async list({ prefix }) {
      return { objects: [...objects.keys()].filter((key) => key.startsWith(prefix)).map((key) => ({ key })), truncated: false };
    },
  };
}

describe("home state store", () => {
  it("answers 423 for a restore point a storage lock holds, so the home keeps it without an exception", async () => {
    const bucket = memoryBucket();
    const url = "http://state.r2/restore-points/1760000000000.json";
    await handleState(new Request(url, { method: "PUT", body: "{}" }), bucket, CONTAINER);
    const locked = { ...bucket, async delete() { throw new Error("delete: The object is locked by the bucket policy. (10069)"); } };
    const answer = await handleState(new Request(url, { method: "DELETE" }), locked, CONTAINER);
    expect(answer.status).toBe(423);
    expect(await answer.text()).toBe(HELD_BY_LOCK_TEXT);
    expect(bucket.objects.has(`homes/${CONTAINER}/restore-points/1760000000000.json`)).toBe(true);
    const failing = { ...bucket, async delete() { throw new Error("delete: We encountered an internal error. (10001)"); } };
    await expect(handleState(new Request(url, { method: "DELETE" }), failing, CONTAINER)).rejects.toThrow("internal error");
  });

  it("keeps each home under its own prefix", () => {
    expect(stateKey(CONTAINER, "http://state.r2/manifest.json")).toBe(`homes/${CONTAINER}/manifest.json`);
    expect(stateKey(CONTAINER, `http://state.r2/blobs/${"b".repeat(64)}`)).toBe(`homes/${CONTAINER}/blobs/${"b".repeat(64)}`);
    expect(stateKey(CONTAINER, "http://state.r2/../other/manifest.json")).toBeNull();
    expect(stateKey(CONTAINER, "http://state.r2/blobs/not-a-hash")).toBeNull();
  });

  it("stores and serves objects, and forgets a whole home", async () => {
    const bucket = memoryBucket();
    const put = await handleState(new Request("http://state.r2/manifest.json", { method: "PUT", body: "{}" }), bucket, CONTAINER);
    expect(put.status).toBe(201);
    const got = await handleState(new Request("http://state.r2/manifest.json"), bucket, CONTAINER);
    expect(await got.text()).toBe("{}");
    expect((await handleState(new Request("http://state.r2/manifest.json"), bucket, "c".repeat(64))).status).toBe(404);
    bucket.objects.set(`homes/${"c".repeat(64)}/manifest.json`, new ArrayBuffer(1));
    expect(await forgetHomeState(bucket, CONTAINER)).toBe(1);
    expect(bucket.objects.has(`homes/${"c".repeat(64)}/manifest.json`)).toBe(true);
  });

  it("keeps a moved home's data under the home it was first saved as", () => {
    const standard = "a".repeat(64);
    const large = "b".repeat(64);
    expect(stateOwner({ containerId: standard, params: { token: "t" } as { home?: string } })).toBe(standard);
    expect(stateOwner({ containerId: standard, params: { home: standard } })).toBe(standard);
    expect(stateOwner({ containerId: large, params: { home: standard } })).toBe(standard);
    expect(stateKey(stateOwner({ containerId: large, params: { home: standard } }), "http://state.r2/manifest.json")).toBe(`homes/${standard}/manifest.json`);
  });

  it("answers only the home's own sync token", async () => {
    const token = "token-of-this-home";
    expect(await authorizedState(new Request("http://state.r2/manifest.json", { headers: { authorization: `Bearer ${token}` } }), token)).toBe(true);
    expect(await authorizedState(new Request("http://state.r2/manifest.json", { headers: { authorization: "Bearer guess" } }), token)).toBe(false);
    expect(await authorizedState(new Request("http://state.r2/manifest.json"), token)).toBe(false);
    expect(await authorizedState(new Request("http://state.r2/manifest.json", { headers: { authorization: `Bearer ${token}` } }), undefined)).toBe(false);
  });
});

describe("cleaning up a home's saved pieces", () => {
  it("lists only this home's pieces and deletes pieces, never the manifest", async () => {
    const bucket = memoryBucket();
    const other = "b".repeat(64);
    const hash = "c".repeat(64);
    bucket.objects.set(`homes/${CONTAINER}/blobs/${hash}`, new ArrayBuffer(1));
    bucket.objects.set(`homes/${CONTAINER}/manifest.json`, new ArrayBuffer(1));
    bucket.objects.set(`homes/${other}/blobs/${"d".repeat(64)}`, new ArrayBuffer(1));
    const listed = await handleState(new Request("http://state.r2/blobs/"), bucket, CONTAINER);
    expect(await listed.json()).toEqual({ hashes: [hash] });
    expect((await handleState(new Request("http://state.r2/manifest.json", { method: "DELETE" }), bucket, CONTAINER)).status).toBe(405);
    expect(bucket.objects.has(`homes/${CONTAINER}/manifest.json`)).toBe(true);
    expect((await handleState(new Request(`http://state.r2/blobs/${hash}`, { method: "DELETE" }), bucket, CONTAINER)).status).toBe(204);
    expect(bucket.objects.has(`homes/${CONTAINER}/blobs/${hash}`)).toBe(false);
    expect(bucket.objects.has(`homes/${other}/blobs/${"d".repeat(64)}`)).toBe(true);
    expect((await handleState(new Request("http://state.r2/blobs/../manifest.json", { method: "DELETE" }), bucket, CONTAINER)).status).toBe(405);
    expect(bucket.objects.has(`homes/${CONTAINER}/manifest.json`)).toBe(true);
  });
});

describe("restore points in a home's state store", () => {
  it("keeps restore points beside the manifest, lists only this home's, and deletes them on request", async () => {
    const bucket = memoryBucket();
    const other = "b".repeat(64);
    expect(stateKey(CONTAINER, "http://state.r2/restore-points/1760900000000.json")).toBe(`homes/${CONTAINER}/restore-points/1760900000000.json`);
    const put = await handleState(new Request("http://state.r2/restore-points/1760900000000.json", { method: "PUT", body: "{\"version\":1}" }), bucket, CONTAINER);
    expect(put.status).toBe(201);
    await handleState(new Request("http://state.r2/restore-points/1760000000000.json", { method: "PUT", body: "{}" }), bucket, CONTAINER);
    bucket.objects.set(`homes/${other}/restore-points/1.json`, new ArrayBuffer(1));
    bucket.objects.set(`homes/${CONTAINER}/restore-points/notes.txt`, new ArrayBuffer(1));
    const listed = await handleState(new Request("http://state.r2/restore-points/"), bucket, CONTAINER);
    expect(await listed.json()).toEqual({ names: ["1760900000000.json", "1760000000000.json"] });
    const got = await handleState(new Request("http://state.r2/restore-points/1760900000000.json"), bucket, CONTAINER);
    expect(await got.text()).toBe("{\"version\":1}");
    expect((await handleState(new Request("http://state.r2/restore-points/1760000000000.json", { method: "DELETE" }), bucket, CONTAINER)).status).toBe(204);
    expect(bucket.objects.has(`homes/${CONTAINER}/restore-points/1760000000000.json`)).toBe(false);
    expect(bucket.objects.has(`homes/${other}/restore-points/1.json`)).toBe(true);
    expect(await forgetHomeState(bucket, CONTAINER)).toBe(2);
  });

  it("refuses any other name under restore points", () => {
    expect(stateKey(CONTAINER, "http://state.r2/restore-points/latest.json")).toBeNull();
    expect(stateKey(CONTAINER, "http://state.r2/restore-points/12.json.bak")).toBeNull();
    expect(stateKey(CONTAINER, "http://state.r2/restore-points/12345678901234567.json")).toBeNull();
    expect(stateKey(CONTAINER, "http://state.r2/restore-points/")).toBeNull();
  });
});

describe("cold archives in the home state store", () => {
  it("isolates archived pieces from normal snapshot cleanup and other homes", async () => {
    const bucket = memoryBucket();
    const hash = "e".repeat(64);
    const url = "http://state.r2/archive/blobs/" + hash;
    expect((await handleState(new Request(url, { method: "PUT", body: "archived" }), bucket, CONTAINER)).status).toBe(201);
    expect(await (await handleState(new Request(url), bucket, CONTAINER)).text()).toBe("archived");
    expect((await handleState(new Request(url), bucket, "f".repeat(64))).status).toBe(404);
    expect(await (await handleState(new Request("http://state.r2/blobs/"), bucket, CONTAINER)).json()).toEqual({ hashes: [] });
    expect(await (await handleState(new Request("http://state.r2/archive/blobs/"), bucket, CONTAINER)).json()).toEqual({ hashes: [hash] });
    expect((await handleState(new Request(url, { method: "DELETE" }), bucket, CONTAINER)).status).toBe(405);
    expect((await handleState(new Request("http://state.r2/archive/index.json", { method: "DELETE" }), bucket, CONTAINER)).status).toBe(405);
  });

  it("refuses an archive upload above the memory bound before writing it", async () => {
    const bucket = memoryBucket();
    const response = await handleState(new Request("http://state.r2/archive/index.json", {
      method: "PUT", body: new Uint8Array(ARCHIVE_UPLOAD_MAX_BYTES + 1),
    }), bucket, CONTAINER);
    expect(response.status).toBe(413);
    expect(bucket.objects.size).toBe(0);
  });
  it("keeps every original blob through a retained snapshot while later unreferenced uploads can be collected", async () => {
    const bucket = memoryBucket(), base = "homes/" + CONTAINER + "/";
    const older = "1".repeat(64), later = "2".repeat(64), cutoff = base + "work-folders/legacy-retention";
    const times = new Map([[base + "blobs/" + older, new Date(100)], [cutoff, new Date(101)], [base + "blobs/" + later, new Date(102)]]);
    for (const key of times.keys()) bucket.objects.set(key, new ArrayBuffer(1));
    bucket.head = async key => bucket.objects.has(key) ? { uploaded: times.get(key) } : null;
    bucket.list = async ({prefix}) => ({ truncated:false, objects:[...bucket.objects.keys()].filter(key => key.startsWith(prefix)).map(key => ({key, uploaded:times.get(key)})) });
    const call = (path: string, method: string) => handleState(new Request("http://state.r2/blobs/" + path, {method}), bucket, CONTAINER);
    expect(await (await call("", "GET")).json()).toEqual({hashes:[later]});
    expect((await call(older, "DELETE")).status).toBe(204);
    expect((await call(older, "GET")).status).toBe(200);
    expect((await call(later, "DELETE")).status).toBe(204);
    expect((await call(later, "GET")).status).toBe(404);
  });

});
