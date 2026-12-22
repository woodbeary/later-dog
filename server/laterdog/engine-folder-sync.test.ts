import { releaseGuestProject as releaseOnNode } from "./engine-folder-release.ts";
import {
  existsSync,
  lstatSync,
  readdirSync,
  mkdtempSync,
  mkdirSync,
  linkSync,
  writeFileSync,
  readFileSync,
  rmSync,
  symlinkSync,
  readlinkSync,
  realpathSync,
  statSync,
  utimesSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { handleWorkFolder, type WorkFolderBucket } from "../../deploy/laterdog/home/src/work-folder-store.ts";
import { workFolderAuthority, type WorkFolderGrant } from "../../shared/work-folder-store.ts";
import { folderHash, FolderStore } from "./engine-folder-store.ts";
import { publishInitialWorkFolder } from "./engine-folder-files.ts";
import { FolderGone, retireEmptyGuestFolder as retireOnNode, syncFolder as syncOnNode } from "./engine-folder-sync.ts";
import { FOLDER_TOOL_TEST_BIN, nativeFolderTool, runFolderTool } from "../testing/folder-tool-native.ts";
import { fileURLToPath } from "node:url";
import { leaveFifo, leaveSocket } from "../testing/special-files.ts";

const native = nativeFolderTool();
const syncFolder = native?.syncFolder ?? syncOnNode;
const retireEmptyGuestFolder = native?.retireEmptyGuestFolder ?? retireOnNode;
const releaseGuestProject = native?.releaseGuestProject ?? releaseOnNode;

const garbage: string[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  while (garbage.length) rmSync(garbage.pop()!, { recursive: true, force: true });
});

function batchOf(url: string, options?: RequestInit): { op: string; objects: { kind: string; sha256: string }[] } | undefined {
  return new URL(url).pathname.endsWith("/batch") && typeof options?.body === "string" ? JSON.parse(options.body) : undefined;
}

function blobsRead(url: string, options?: RequestInit): number {
  const batch = batchOf(url, options);
  if (batch) return batch.op === "get" ? batch.objects.filter((object) => object.kind === "blobs").length : 0;
  return new URL(url).pathname.split("/").at(-2) === "blobs" && (options?.method ?? "GET") === "GET" ? 1 : 0;
}

const paths = (root: string) => (readdirSync(root, { recursive: true }) as string[]).sort();

async function fixture() {
  const origin = "http://127.0.0.1:7490",
    base = origin + "/api/work-folders/v1/dog/project",
    secret = "test-bootstrap";
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "dog-folders-")));
  garbage.push(dir);
  const objects = new Map<string, { bytes: Uint8Array; etag: string }>();
  const bucket: WorkFolderBucket = {
    async list({prefix}){return {objects:[...objects.keys()].filter(k=>k.startsWith(prefix)).map(key=>({key})),truncated:false};},
    async head(k) {
      const hit = objects.get(k);
      return hit ? { size: hit.bytes.byteLength } : null;
    },
    async get(k) {
      const hit = objects.get(k);
      return hit
        ? { etag: hit.etag, size: hit.bytes.byteLength, body: new Response(Buffer.from(hit.bytes)).body! }
        : null;
    },
    async put(k, data, opts) {
      const old = objects.get(k),
        cond = opts.onlyIf;
      if ("etagMatches" in cond ? old?.etag !== cond.etagMatches : old) return null;
      const bytes =
        typeof data === "string"
          ? Buffer.from(data)
          : data instanceof ReadableStream
            ? new Uint8Array(await new Response(data).arrayBuffer())
            : new Uint8Array(data);
      objects.set(k, { bytes, etag: crypto.randomUUID() });
      return {};
    },
  };
  vi.stubGlobal("fetch", async (url: string, options: RequestInit) =>
    handleWorkFolder(new Request(url, options), bucket, "0".repeat(64), origin, secret),
  );
  const owner = await workFolderAuthority(secret, "dog", "project");
  async function grant(id: string, folderId = "project") {
    const authority = await workFolderAuthority(secret, "dog", folderId);
    const r = await fetch(origin + "/api/work-folders/v1/dog/" + folderId + "/grant", {
      method: "POST",
      headers: { authorization: "Bearer " + authority },
      body: JSON.stringify({ guestId: id }),
    });
    if (!r.ok) throw Error("Fixture grant failed " + r.status);
    return (await r.json()) as WorkFolderGrant;
  }
  const a = await grant("cmp_alpha"),
    b = await grant("cmp_beta");
  const store = new FolderStore(a, () => {}),
    src = join(dir, "source"),
    left = join(dir, "left"),
    right = join(dir, "right");
  mkdirSync(src);
  const state = join(dir, "state");
  return {
    src,
    store,
    objects,
    base,
    owner,
    state,
    dir,
    grant,
    left,
    right,
    a,
    b,
    syncA: () => syncFolder({ path: left, grant: a }, state),
    syncB: () => syncFolder({ path: right, grant: b }, state),
  };
}

describe("assigned working folders on guest computers", () => {
  it("goes on to the other folders when one cannot be saved, and still reports the failure", async () => {
    const state = realpathSync(mkdtempSync(join(tmpdir(), "dog-folder-state-")));
    garbage.push(state);
    for (const letter of ["a", "b"]) {
      mkdirSync(join(state, letter.repeat(64)));
      writeFileSync(join(state, letter.repeat(64), "grant.json"), JSON.stringify({ path: `/nowhere/${letter}` }));
    }
    const binary = process.env[FOLDER_TOOL_TEST_BIN];
    const script = fileURLToPath(new URL("engine-folder-cli.ts", import.meta.url));

    const run = await runFolderTool(binary ?? process.execPath, [...(binary ? [] : [script]), "flush-all", "", state], "");

    expect(run.code).toBe(1);
    expect(run.stderr).toContain(join(state, "a".repeat(64), "grant.json"));
    expect(run.stderr).toContain(join(state, "b".repeat(64), "grant.json"));
  });

  it("removes only an empty directory and preserves an unpublished file written directly on the computer", async () => {
    const f = await fixture();
    await publishInitialWorkFolder(f.src, f.store);
    await f.syncA();
    const path = join(f.left, "unsaved");
    writeFileSync(path, "keep this");
    await expect(retireEmptyGuestFolder(f.left, f.state)).rejects.toHaveProperty("code", "ENOTEMPTY");
    expect((await f.store.head())?.state).toBe("live");
    expect(readFileSync(path, "utf8")).toBe("keep this");
    rmSync(path);
    expect(await retireEmptyGuestFolder(f.left, f.state)).toBe(true);
    expect((await f.store.head())?.state).toBe("tombstone");
    expect(existsSync(f.left)).toBe(false);
  });
  it("reports a save into a folder that was never published or was deleted as a folder that is gone", async () => {
    const f = await fixture();
    await expect(syncOnNode({ path: f.left, grant: f.a }, f.state, undefined, () => {}, "/data", "save")).rejects.toBeInstanceOf(FolderGone);
    await publishInitialWorkFolder(f.src, f.store);
    await syncOnNode({ path: f.right, grant: f.b }, f.state);
    expect(await retireOnNode(f.right, f.state)).toBe(true);
    expect((await f.store.head())?.state).toBe("tombstone");
    await expect(syncOnNode({ path: f.left, grant: f.a }, f.state, undefined, () => {}, "/data", "save")).rejects.toBeInstanceOf(FolderGone);
  });
  it("hydrates exact durable data and permissions, refreshes a scoped token, checkpoints and restores an evicted guest tree", async () => {
    const f = await fixture();
    mkdirSync(join(f.src, "empty"), { mode: 0o751 });
    mkdirSync(join(f.src, "dist"));
    writeFileSync(join(f.src, "dist", "report"), "sha me", { mode: 0o654 });
    symlinkSync("dist/report", join(f.src, "alias"));
    utimesSync(join(f.src, "dist", "report"), 1112345.123, 1112345.123);
    await publishInitialWorkFolder(f.src, f.store);
    await syncFolder({ path: f.left, grant: { ...f.a, accessToken: "expired", expiresAt: 0 } }, f.state);
    expect(readFileSync(join(f.left, "alias"), "utf8")).toBe("sha me");
    expect(statSync(join(f.left, "empty")).mode & 0o777).toBe(0o751);
    expect(statSync(join(f.left, "dist", "report")).mtimeMs).toBeCloseTo(1112345123, 1);
    writeFileSync(join(f.left, "dist", "report"), "updated");
    await f.syncA();
    rmSync(f.left, { recursive: true });
    await f.syncA();
    expect(readFileSync(join(f.left, "alias"), "utf8")).toBe("updated");
    await f.syncB();
    expect(readFileSync(join(f.right, "dist", "report"), "utf8")).toBe("updated");
    expect(readlinkSync(join(f.right, "alias"))).toBe("dist/report");
  });
  it("publishes a save cut off part way by the next checkout, so a restart during the save loses nothing", async () => {
    const f = await fixture();
    await publishInitialWorkFolder(f.src, f.store);
    await f.syncA();
    writeFileSync(join(f.left, "reply-turn.txt"), "made during the turn");
    const reach = globalThis.fetch;
    vi.stubGlobal("fetch", async (url: string, options: RequestInit) => {
      if ((options?.method ?? "GET") !== "GET") throw new Error("the home restarted");
      return reach(url, options);
    });
    await expect(f.syncA()).rejects.toThrow();
    vi.stubGlobal("fetch", reach);
    await f.syncB();
    expect(existsSync(join(f.right, "reply-turn.txt"))).toBe(false);
    await f.syncA();
    await f.syncB();
    expect(readFileSync(join(f.right, "reply-turn.txt"), "utf8")).toBe("made during the turn");
  });
  it("saves a changed file with one publish request carrying its pages and the commit", async () => {
    const f = await fixture();
    await publishInitialWorkFolder(f.src, f.store);
    await f.syncA();
    writeFileSync(join(f.left, "reply-turn.txt"), "made during the turn");
    const reach = globalThis.fetch;
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (url: string, options: RequestInit) => {
      calls.push(`${options?.method ?? "GET"} ${new URL(url).pathname.split("/").slice(-2).join("/")}`);
      return reach(url, options);
    });
    await f.syncA();
    vi.stubGlobal("fetch", reach);
    expect(calls.filter((call) => call.startsWith("POST") && call.endsWith("/publish"))).toHaveLength(1);
    expect(calls.some((call) => call.includes("/commit"))).toBe(false);
    expect(calls.filter((call) => call.startsWith("PUT manifests")).length).toBeLessThanOrEqual(1);
    await f.syncB();
    expect(readFileSync(join(f.right, "reply-turn.txt"), "utf8")).toBe("made during the turn");
  });

  it("saves a file added near the top of a large folder as small page uploads and one commit, so no single request carries the folder", async () => {
    const f = await fixture();
    for (let n = 0; n < 1200; n++) writeFileSync(join(f.src, `note-${String(n).padStart(4, "0")}.txt`), `note ${n}`);
    await publishInitialWorkFolder(f.src, f.store);
    await f.syncA();
    writeFileSync(join(f.left, "0-first.txt"), "sorts ahead of every note");
    const reach = globalThis.fetch;
    const calls: { call: string; pages: number }[] = [];
    vi.stubGlobal("fetch", async (url: string, options: RequestInit) => {
      const call = `${options?.method ?? "GET"} ${new URL(url).pathname.split("/").slice(-2).join("/")}`;
      const pages = call.endsWith("/publish") && typeof options?.body === "string" ? JSON.parse(options.body).pages.length : 0;
      calls.push({ call, pages });
      return reach(url, options);
    });
    await f.syncA();
    vi.stubGlobal("fetch", reach);
    expect(calls.filter(({ call }) => call.endsWith("/publish"))).toEqual([]);
    expect(calls.filter(({ call }) => call.startsWith("PUT manifests")).length).toBeGreaterThan(8);
    expect(calls.filter(({ call }) => call.endsWith("/commit"))).toHaveLength(1);
    await f.syncB();
    expect(readFileSync(join(f.right, "0-first.txt"), "utf8")).toBe("sorts ahead of every note");
    expect(readFileSync(join(f.right, "note-1199.txt"), "utf8")).toBe("note 1199");
  }, 60_000);

  it("saves a folder at sleep without downloading durable files the computer never checked out", async () => {
    const f = await fixture();
    for (let n = 0; n < 20; n++) writeFileSync(join(f.src, `durable-${n}.txt`), `durable ${n}`);
    await publishInitialWorkFolder(f.src, f.store);
    mkdirSync(f.left);
    writeFileSync(join(f.left, "written-before-checkout.txt"), "keep me");
    const reach = globalThis.fetch;
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (url: string, options: RequestInit) => {
      calls.push(`${options?.method ?? "GET"} ${new URL(url).pathname.split("/").at(-2)}`);
      return reach(url, options);
    });
    await syncFolder({ path: f.left, grant: f.a }, f.state, undefined, undefined, "/data", "save");
    vi.stubGlobal("fetch", reach);
    expect(calls.filter((call) => call === "GET blobs")).toEqual([]);
    expect(existsSync(join(f.left, "durable-0.txt"))).toBe(false);
    await f.syncB();
    expect(readFileSync(join(f.right, "written-before-checkout.txt"), "utf8")).toBe("keep me");
    expect(readFileSync(join(f.right, "durable-19.txt"), "utf8")).toBe("durable 19");
    await f.syncA();
    expect(readFileSync(join(f.left, "durable-19.txt"), "utf8")).toBe("durable 19");
    expect(readFileSync(join(f.left, "written-before-checkout.txt"), "utf8")).toBe("keep me");
  });

  it("resumes a first checkout cut off part way without downloading again the files that already arrived", async () => {
    const f = await fixture();
    for (let n = 0; n < 30; n++) writeFileSync(join(f.src, `arrived-${String(n).padStart(2, "0")}.txt`), `arrived ${n} ${"x".repeat(200_000 + n)}`);
    await publishInitialWorkFolder(f.src, f.store);
    const reach = globalThis.fetch;
    let blobs = 0;
    vi.stubGlobal("fetch", async (url: string, options: RequestInit) => {
      const reading = blobsRead(url, options);
      if (reading && blobs >= 12) throw new Error("the computer went to sleep");
      blobs += reading;
      return reach(url, options);
    });
    await expect(f.syncA()).rejects.toThrow();
    let again = 0;
    vi.stubGlobal("fetch", async (url: string, options: RequestInit) => {
      again += blobsRead(url, options);
      return reach(url, options);
    });
    await f.syncA();
    vi.stubGlobal("fetch", reach);
    expect(again).toBeLessThanOrEqual(30 - 12);
    expect(readFileSync(join(f.left, "arrived-29.txt"), "utf8")).toBe(`arrived 29 ${"x".repeat(200_029)}`);
    expect(existsSync(join(f.state))).toBe(true);
  });

  it("saves and opens a folder of many small files in a few requests, where the native tool does the work", async () => {
    const f = await fixture();
    writeFileSync(join(f.src, "seed.txt"), "seed");
    await publishInitialWorkFolder(f.src, f.store);
    await f.syncA();
    mkdirSync(join(f.left, "deps", "pkg"), { recursive: true });
    for (let n = 0; n < 300; n++) writeFileSync(join(f.left, "deps", "pkg", `module-${String(n).padStart(3, "0")}.js`), n % 50 === 0 ? "" : `export const n = ${n % 7};\n${"/".repeat(n)}`);
    writeFileSync(join(f.left, "deps", "large.bin"), Buffer.alloc(300 * 1024, 7));
    const reach = globalThis.fetch;
    const count = async (run: () => Promise<unknown>) => {
      const calls: string[] = [];
      vi.stubGlobal("fetch", async (url: string, options: RequestInit) => {
        const batch = batchOf(url, options);
        calls.push(batch ? `batch ${batch.op} ${batch.objects.length}` : `${options?.method ?? "GET"} ${new URL(url).pathname.split("/").at(-2)}`);
        return reach(url, options);
      });
      await run();
      vi.stubGlobal("fetch", reach);
      return calls;
    };
    const saving = await count(f.syncA);
    const opening = await count(f.syncB);
    for (const n of [0, 1, 149, 299]) expect(readFileSync(join(f.right, "deps", "pkg", `module-${String(n).padStart(3, "0")}.js`), "utf8")).toBe(n % 50 === 0 ? "" : `export const n = ${n % 7};\n${"/".repeat(n)}`);
    expect(readFileSync(join(f.right, "deps", "large.bin")).equals(Buffer.alloc(300 * 1024, 7))).toBe(true);
    if (!native) return;
    expect(saving.filter((call) => call.startsWith("batch put")).length).toBeGreaterThan(0);
    expect(saving.filter((call) => call === "PUT blobs")).toHaveLength(1);
    expect(saving.length).toBeLessThan(60);
    expect(opening.filter((call) => call.startsWith("batch get")).length).toBeGreaterThan(0);
    expect(opening.filter((call) => call === "GET blobs")).toHaveLength(1);
    expect(opening.length).toBeLessThan(40);
  });

  it("saves and opens the same folder one file at a time when durable storage has no batch route for it", async () => {
    const f = await fixture();
    writeFileSync(join(f.src, "seed.txt"), "seed");
    await publishInitialWorkFolder(f.src, f.store);
    await f.syncA();
    for (let n = 0; n < 40; n++) writeFileSync(join(f.left, `plain-${n}.txt`), `plain ${n}`);
    const reach = globalThis.fetch;
    let refused = 0;
    vi.stubGlobal("fetch", async (url: string, options: RequestInit) => {
      if (!batchOf(url, options)) return reach(url, options);
      refused++;
      return new Response(JSON.stringify({ error: "forbidden" }), { status: 403 });
    });
    await f.syncA();
    const saved = refused;
    await f.syncB();
    vi.stubGlobal("fetch", reach);
    expect(readFileSync(join(f.right, "plain-39.txt"), "utf8")).toBe("plain 39");
    expect(readFileSync(join(f.right, "plain-0.txt"), "utf8")).toBe("plain 0");
    if (!native) return;
    expect(saved).toBeGreaterThan(0);
    expect(saved).toBeLessThanOrEqual(6);
    expect(refused).toBeGreaterThan(saved);
    expect(refused - saved).toBeLessThanOrEqual(6);
  });

  it("keeps a file whose batched copy arrived damaged out of the folder and fetches it again on its own", async () => {
    const f = await fixture();
    for (let n = 0; n < 12; n++) writeFileSync(join(f.src, `whole-${n}.txt`), `whole ${n}`);
    await publishInitialWorkFolder(f.src, f.store);
    const reach = globalThis.fetch;
    let single = 0;
    vi.stubGlobal("fetch", async (url: string, options: RequestInit) => {
      const batch = batchOf(url, options);
      single += batch ? 0 : blobsRead(url, options);
      const answer = await reach(url, options);
      if (batch?.op !== "get" || !batch.objects.some((object) => object.kind === "blobs")) return answer;
      const body = (await answer.json()) as { objects: { base64?: string }[] };
      body.objects[0]!.base64 = Buffer.from("not what was stored").toString("base64");
      delete body.objects[1]!.base64;
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    });
    await f.syncA();
    vi.stubGlobal("fetch", reach);
    for (let n = 0; n < 12; n++) expect(readFileSync(join(f.left, `whole-${n}.txt`), "utf8")).toBe(`whole ${n}`);
    if (native) expect(single).toBe(2);
  });

  it("saves one changed file in a large folder without rewriting the listing pages that durable storage already holds", async () => {
    const f = await fixture();
    for (let n = 0; n < 300; n++) writeFileSync(join(f.src, `kept-${String(n).padStart(3, "0")}.txt`), `kept ${n}`);
    await publishInitialWorkFolder(f.src, f.store);
    await f.syncA();
    writeFileSync(join(f.left, "kept-150.txt"), "changed during a turn");
    const reach = globalThis.fetch;
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (url: string, options: RequestInit) => {
      calls.push(`${options?.method ?? "GET"} ${new URL(url).pathname.split("/").at(-2)}`);
      return url.endsWith("/publish") ? new Response(JSON.stringify({ error: "not_found" }), { status: 404 }) : reach(url, options);
    });
    await f.syncA();
    vi.stubGlobal("fetch", reach);
    expect(calls.filter((call) => call === "PUT manifests").length).toBeLessThanOrEqual(4);
    expect(calls.filter((call) => call === "HEAD manifests").length).toBeLessThanOrEqual(4);
    await f.syncB();
    expect(readFileSync(join(f.right, "kept-150.txt"), "utf8")).toBe("changed during a turn");
  });

  it("writes a listing page only after the pages it lists are stored, however slowly storage answers", async () => {
    const f = await fixture();
    for (let n = 0; n < 300; n++) writeFileSync(join(f.src, `kept-${String(n).padStart(3, "0")}.txt`), `kept ${n}`);
    await publishInitialWorkFolder(f.src, f.store);
    await f.syncA();
    for (let n = 0; n < 300; n += 40) writeFileSync(join(f.left, `kept-${String(n).padStart(3, "0")}.txt`), `changed ${n}`);
    const reach = globalThis.fetch;
    const refused: number[] = [];
    vi.stubGlobal("fetch", async (url: string, options: RequestInit) => {
      if (url.endsWith("/publish")) return new Response(JSON.stringify({ error: "not_found" }), { status: 404 });
      const leaf = options?.method === "PUT" && url.includes("/manifests/") && !Buffer.from(options.body as Uint8Array).toString("utf8").includes('"kind":"pages"');
      if (leaf) await new Promise((resolve) => setTimeout(resolve, 40));
      const response = await reach(url, options);
      if (response.status === 422) refused.push(response.status);
      return response;
    });
    await f.syncA();
    vi.stubGlobal("fetch", reach);
    expect(refused).toEqual([]);
    await f.syncB();
    expect(readFileSync(join(f.right, "kept-120.txt"), "utf8")).toBe("changed 120");
  });

  it("falls back to page writes and a commit when the home does not offer one-request saves yet", async () => {
    const f = await fixture();
    await publishInitialWorkFolder(f.src, f.store);
    await f.syncA();
    writeFileSync(join(f.left, "older-home.txt"), "saved the old way");
    const reach = globalThis.fetch;
    const calls: string[] = [];
    vi.stubGlobal("fetch", async (url: string, options: RequestInit) => {
      calls.push(`${options?.method ?? "GET"} ${new URL(url).pathname.split("/").at(-1)}`);
      return url.endsWith("/publish") ? new Response(JSON.stringify({ error: "not_found" }), { status: 404 }) : reach(url, options);
    });
    await f.syncA();
    vi.stubGlobal("fetch", reach);
    expect(calls.filter((call) => call.endsWith(" publish"))).toHaveLength(1);
    expect(calls).toContain("POST commit");
    await f.syncB();
    expect(readFileSync(join(f.right, "older-home.txt"), "utf8")).toBe("saved the old way");
  });

  it("waits out a rate-limited network and finishes the checkout instead of failing it", async () => {
    const f = await fixture();
    writeFileSync(join(f.src, "big.txt"), "content");
    await publishInitialWorkFolder(f.src, f.store);
    const reach = globalThis.fetch;
    let limited = 2;
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      vi.stubGlobal("fetch", async (url: string, options: RequestInit) => {
        if (limited > 0 && url.includes("/blobs/")) {
          limited -= 1;
          return new Response(JSON.stringify({ error: { code: "rate_limited" } }), { status: 429, headers: { "retry-after": "2" } });
        }
        return reach(url, options);
      });
      const checkout = f.syncA();
      await vi.advanceTimersByTimeAsync(10_000);
      await checkout;
    } finally { vi.useRealTimers(); vi.stubGlobal("fetch", reach); }
    expect(limited).toBe(0);
    expect(readFileSync(join(f.left, "big.txt"), "utf8")).toBe("content");
  });

  it("retains older read-only memory mirrors in durable storage and opens the current memory on first checkout", async () => {
    const f = await fixture();
    const data = join(f.dir, "data");
    const workspace = join(data, ".laterdog", "workspaces", "dog");
    const grant = await f.grant("cmp_alpha", "dog");
    const store = new FolderStore(grant, () => {});
    mkdirSync(join(f.src, "memory"));
    mkdirSync(join(workspace, "memory"), { recursive: true });
    writeFileSync(join(f.src, "MEMORY.md"), "current memory", { mode: 0o600 });
    writeFileSync(join(f.src, "memory", "topic.md"), "current topic", { mode: 0o640 });
    writeFileSync(join(workspace, "MEMORY.md"), "older memory", { mode: 0o400 });
    writeFileSync(join(workspace, "memory", "topic.md"), "older topic", { mode: 0o440 });
    await publishInitialWorkFolder(f.src, store);
    const checkout = () => syncFolder({ path: workspace, grant }, f.state, undefined, undefined, data);

    const first = await checkout();
    expect(readFileSync(join(workspace, "MEMORY.md"), "utf8")).toBe("current memory");
    expect(readFileSync(join(workspace, "memory", "topic.md"), "utf8")).toBe("current topic");
    const files = [...(await store.tree(first.manifest)).entries.values()].filter(entry =>
      entry.kind === "file" && entry.path.startsWith(".laterdog-preserved-memory/"),
    );
    expect(files).toHaveLength(2);
    for (const entry of files) {
      expect(readFileSync(join(workspace, entry.path), "utf8")).toBe(
        entry.path.endsWith("/MEMORY.md") ? "older memory" : "older topic",
      );
    }
    expect((await checkout()).revision).toBe(first.revision);
    rmSync(workspace, { recursive: true });
    expect((await checkout()).revision).toBe(first.revision);
    for (const entry of files) expect(existsSync(join(workspace, entry.path))).toBe(true);
  });

  it("keeps the durable copy of an untracked writable memory conflict and the computer\u2019s copy beside it, so the folder still opens", async () => {
    const f = await fixture();
    const data = join(f.dir, "data");
    const workspace = join(data, ".laterdog", "workspaces", "dog");
    const grant = await f.grant("cmp_alpha", "dog");
    const store = new FolderStore(grant, () => {});
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(f.src, "MEMORY.md"), "published", { mode: 0o600 });
    writeFileSync(join(workspace, "MEMORY.md"), "local edit", { mode: 0o600 });
    await publishInitialWorkFolder(f.src, store);
    const before = await store.head();

    await syncFolder({ path: workspace, grant }, f.state, undefined, undefined, data);
    expect((await store.head())?.revision).not.toBe(before?.revision);
    expect(readFileSync(join(workspace, "MEMORY.md"), "utf8")).toBe("published");
    const kept = readdirSync(workspace).filter((name) => name.startsWith("MEMORY.md.computer-") && name.endsWith(".preserved"));
    expect(kept).toHaveLength(1);
    expect(readFileSync(join(workspace, kept[0]!), "utf8")).toBe("local edit");
    await syncFolder({ path: workspace, grant }, f.state, undefined, undefined, data);
    expect(readdirSync(workspace).filter((name) => name.endsWith(".preserved"))).toHaveLength(1);
  });

  it("merges disjoint writers, keeps both sides of a conflicting working file, and preserves durable history", async () => {
    const f = await fixture();
    writeFileSync(join(f.src, "same"), "base");
    await publishInitialWorkFolder(f.src, f.store);
    await Promise.all([f.syncA(), f.syncB()]);
    writeFileSync(join(f.left, "a"), "left");
    writeFileSync(join(f.right, "b"), "right");
    await Promise.all([f.syncA(), f.syncB()]);
    await f.syncA();
    expect(readFileSync(join(f.left, "b"), "utf8")).toBe("right");
    writeFileSync(join(f.left, "same"), "from-a");
    writeFileSync(join(f.right, "same"), "from-b");
    await f.syncA();
    const merged = await f.syncB();
    expect(readFileSync(join(f.right, "same"), "utf8")).toBe("from-a");
    const kept = readdirSync(f.right).filter((name) => name.startsWith("same.computer-") && name.endsWith(".preserved"));
    expect(kept).toHaveLength(1);
    expect(readFileSync(join(f.right, kept[0]!), "utf8")).toBe("from-b");
    const winner = await f.syncA();
    expect(winner.revision).toBe(merged.revision);
    expect(readFileSync(join(f.left, kept[0]!), "utf8")).toBe("from-b");
    const gone = await fetch(f.base + "/commit", {
      method: "POST",
      headers: { authorization: "Bearer " + f.owner },
      body: JSON.stringify({ parent: winner.revision, manifest: null }),
    });
    expect(gone.ok).toBe(true);
    await expect(f.syncA()).rejects.toThrow("deleted");
    expect(readFileSync(join(f.left, "same"), "utf8")).toBe("from-a");
  });
  it("keeps original absolute links in their durable history and only exposes confined materializations", async () => {
    const f = await fixture();
    mkdirSync(join(f.src, "d"));
    writeFileSync(join(f.src, "d", "read"), "ok");
    symlinkSync(join(f.src, "d", "read"), join(f.src, "inside"));
    symlinkSync("/etc/hostname", join(f.src, "denied"));
    await publishInitialWorkFolder(f.src, f.store);
    await f.syncA();
    expect(readFileSync(join(f.left, "inside"), "utf8")).toBe("ok");
    expect(() => readFileSync(join(f.left, "denied"))).toThrow();
    expect(readlinkSync(join(f.left, "denied"))).toBe("denied");
    const x = await f.syncA(),
      m = await f.store.tree(x.manifest);
    expect(m.entries.get("inside")).toMatchObject({ target: join(f.src, "d", "read"), scopedTarget: "d/read" });
    expect(m.entries.get("denied")).toMatchObject({ target: "/etc/hostname", scopedTarget: null });
  });
  it("mounts only a separately authorized named project, excludes its alias from loose files, and revokes access without changing original link bytes", async () => {
    const f = await fixture(),
      data = join(f.dir, "data"),
      project = join(data, "reflow"),
      loose = join(data, ".laterdog-owned-work", "visible"),
      task = join(data, ".laterdog", "task-workspaces", "bot", "task");
    const scope = async (path: string, id: string) => ({ path, grant: await f.grant("cmp_alpha", id) });
    const p = await scope(project, "project-" + folderHash(project)),
      l = await scope(loose, "loose"),
      t = await scope(task, "task-test");
    const checkout = (binding: Parameters<typeof syncFolder>[0]) =>
      syncFolder(binding, f.state, undefined, undefined, data);
    const projectSeed = join(f.dir, "project-seed"),
      looseSeed = join(f.dir, "loose-seed");
    mkdirSync(projectSeed);
    mkdirSync(looseSeed);
    mkdirSync(join(projectSeed, "fixtures"));
    writeFileSync(join(projectSeed, "fixtures", "answer"), "project proof");
    const original = join(project, "fixtures", "answer");
    symlinkSync(original, join(f.src, "shared"));
    symlinkSync(join(project, "transient-link", "outside"), join(f.src, "indirect"));
    symlinkSync("/etc/hostname", join(f.src, "system"));
    for (const [path, b] of [
      [f.src, t],
      [projectSeed, p],
      [looseSeed, l],
    ] as const)
      await publishInitialWorkFolder(path, new FolderStore(b.grant, () => {}));
    const enabled = { ...t, linkProjects: [project] };
    await expect(checkout(enabled)).rejects.toThrow("verified checkout");
    await checkout(p);
    writeFileSync(join(f.dir, "outside"), "out of scope");
    symlinkSync(f.dir, join(project, "transient-link"));
    await checkout(t);
    expect(readlinkSync(join(task, "shared"))).toBe("shared");
    const originalRevision = await checkout(enabled);
    expect(readFileSync(join(task, "shared"), "utf8")).toBe("project proof");
    expect(readlinkSync(join(task, "system"))).toBe("system");
    expect(readlinkSync(join(task, "indirect"))).toBe("indirect");
    const disabled = await checkout({ ...t, linkProjects: [] });
    expect(disabled.revision).toBe(originalRevision.revision);
    expect(readlinkSync(join(task, "shared"))).toBe("shared");
    const rm = await new FolderStore(t.grant, () => {}).tree(disabled.manifest);
    expect(rm.entries.get("shared")).toMatchObject({ target: original, scopedTarget: null });
    const aliases = [{ name: "reflow", target: project }];
    await checkout({ ...l, aliases });
    expect(readlinkSync(join(loose, "reflow"))).toBe("../../reflow");
    expect(readFileSync(join(loose, "reflow", "fixtures", "answer"), "utf8")).toBe("project proof");
    writeFileSync(join(loose, "notes"), "owned");
    const flushed = await checkout(l),
      lm = await new FolderStore(l.grant, () => {}).tree(flushed.manifest);
    expect([...lm.entries.keys()]).toEqual(["notes"]);
    await checkout({ ...l, aliases: [] });
    writeFileSync(join(loose, "reflow"), "owned conflicting file");
    await expect(checkout({ ...l, aliases })).rejects.toThrow("conflicts");
    expect(readFileSync(join(loose, "reflow"), "utf8")).toBe("owned conflicting file");
  });
  it("restores a linked set to a single inode, preserves independent identical files, and can split and rejoin its records", async () => {
    const f = await fixture();
    const d = join(f.src, "nested");
    mkdirSync(d);
    const original = join(f.src, "a"),
      outside = join(f.dir, "outside-link");
    writeFileSync(original, "linked");
    linkSync(original, join(d, "b"));
    linkSync(original, join(d, "c"));
    linkSync(original, outside);
    writeFileSync(join(f.src, "other"), "linked");
    const head = await publishInitialWorkFolder(f.src, f.store);
    const manifest = await f.store.tree(head.manifest!);
    expect(manifest.entries.get("nested/b")).toMatchObject({ hardlink: "a" });
    expect(manifest.entries.get("other")).not.toHaveProperty("hardlink");
    await f.syncA();
    const inode = (base: string, path: string) => statSync(join(base, path)).ino;
    expect(inode(f.left, "a")).toBe(inode(f.left, "nested/c"));
    expect(statSync(join(f.left, "a")).nlink).toBe(3);
    expect(inode(f.left, "a")).not.toBe(inode(f.left, "other"));
    writeFileSync(join(f.left, "nested/b"), "new-content");
    await f.syncA();
    await f.syncB();
    expect(readFileSync(join(f.right, "a"), "utf8")).toBe("new-content");
    expect(inode(f.right, "a")).toBe(inode(f.right, "nested/b"));
    rmSync(join(f.left, "nested/b"));
    writeFileSync(join(f.left, "nested/b"), "new-content");
    await f.syncA();
    await f.syncB();
    expect(inode(f.right, "nested/b")).not.toBe(inode(f.right, "a"));
    rmSync(join(f.left, "nested/b"));
    linkSync(join(f.left, "a"), join(f.left, "nested/b"));
    await f.syncA();
    await f.syncB();
    expect(inode(f.right, "nested/b")).toBe(inode(f.right, "a"));
    const tip = await f.store.head(),
      tree = await f.store.tree(tip!.manifest!);
    const b = tree.entries.get("nested/b");
    if (b?.kind !== "file") throw Error("Fixture missing file");
    b.sha256 = "f".repeat(64);
    expect(await f.store.publish(tree, tip!.revision)).toBeTruthy();
    await expect(f.syncB()).rejects.toThrow("hard link");
    expect(inode(f.right, "a")).toBe(inode(f.right, "nested/b"));
  });
  it("saves and opens a folder a job left a socket and a FIFO in, and leaves them where they are", async () => {
    const f = await fixture();
    mkdirSync(join(f.src, "tmp"));
    await publishInitialWorkFolder(f.src, f.store);
    await f.syncA();
    leaveFifo(join(f.left, "queue"));
    leaveSocket(join(f.left, "tmp", "job.sock"));
    writeFileSync(join(f.left, "tmp", "result"), "written after the job");
    const saved = await f.syncA();
    expect([...(await f.store.tree(saved.manifest)).entries.keys()].sort()).toEqual(["tmp", "tmp/result"]);
    await f.syncB();
    expect(paths(f.right)).toEqual(["tmp", join("tmp", "result")]);
    writeFileSync(join(f.right, "tmp", "reply"), "from the other computer");
    await f.syncB();
    await f.syncA();
    expect(readFileSync(join(f.left, "tmp", "reply"), "utf8")).toBe("from the other computer");
    expect(lstatSync(join(f.left, "queue")).isFIFO()).toBe(true);
    expect(lstatSync(join(f.left, "tmp", "job.sock")).isSocket()).toBe(true);
  });

  it.each([
    {
      inTheWay: "a new file where a FIFO stands",
      block: (left: string) => leaveFifo(join(left, "report")),
      change: (right: string) => writeFileSync(join(right, "report"), "saved"),
      file: "report",
    },
    {
      inTheWay: "a changed file that a socket replaced",
      block: (left: string) => {
        rmSync(join(left, "run", "pid"));
        leaveSocket(join(left, "run", "pid"));
      },
      change: (right: string) => writeFileSync(join(right, "run", "pid"), "saved"),
      file: join("run", "pid"),
    },
    {
      inTheWay: "a folder where a socket stands",
      block: (left: string) => leaveSocket(join(left, "logs")),
      change: (right: string) => {
        mkdirSync(join(right, "logs"));
        writeFileSync(join(right, "logs", "out"), "saved");
      },
      file: join("logs", "out"),
    },
    {
      inTheWay: "removed folders that still hold a socket and a FIFO",
      block: (left: string) => {
        leaveFifo(join(left, "run", "pipe"));
        leaveSocket(join(left, "run", "deep", "job.sock"));
      },
      change: (right: string) => {
        rmSync(join(right, "run"), { recursive: true });
        writeFileSync(join(right, "after"), "saved");
      },
      file: "after",
    },
    {
      inTheWay: "a file where a folder holding a FIFO stands",
      block: (left: string) => leaveFifo(join(left, "run", "deep", "pipe")),
      change: (right: string) => {
        rmSync(join(right, "run"), { recursive: true });
        writeFileSync(join(right, "run"), "saved");
      },
      file: "run",
    },
    {
      inTheWay: "a file where a folder that directly holds a FIFO stands",
      block: (left: string) => leaveFifo(join(left, "run", "pipe")),
      change: (right: string) => {
        rmSync(join(right, "run"), { recursive: true });
        writeFileSync(join(right, "run"), "saved");
      },
      file: "run",
    },
  ])("opens $inTheWay with the saved copy", async ({ block, change, file }) => {
    const f = await fixture();
    mkdirSync(join(f.src, "run", "deep"), { recursive: true });
    writeFileSync(join(f.src, "run", "pid"), "1");
    writeFileSync(join(f.src, "run", "deep", "state"), "up");
    await publishInitialWorkFolder(f.src, f.store);
    await f.syncA();
    await f.syncB();
    block(f.left);
    change(f.right);
    await f.syncB();
    await f.syncA();
    expect(paths(f.left)).toEqual(paths(f.right));
    expect(lstatSync(join(f.left, file)).isFile()).toBe(true);
    expect(readFileSync(join(f.left, file), "utf8")).toBe("saved");
    const settled = await f.syncA();
    expect(settled.revision).toBe((await f.syncB()).revision);
  });

  it("opens a link where a folder that directly holds a socket stands", async () => {
    const f = await fixture();
    mkdirSync(join(f.src, "run"));
    writeFileSync(join(f.src, "run", "pid"), "1");
    writeFileSync(join(f.src, "target"), "up");
    await publishInitialWorkFolder(f.src, f.store);
    await f.syncA();
    await f.syncB();
    leaveSocket(join(f.left, "run", "job.sock"));
    rmSync(join(f.right, "run"), { recursive: true });
    symlinkSync("target", join(f.right, "run"));
    await f.syncB();
    await f.syncA();
    expect(readlinkSync(join(f.left, "run"))).toBe("target");
    expect(paths(f.left)).toEqual(paths(f.right));
  });

  it("saves a file that took the place of a folder when the other computer only left a FIFO in that folder", async () => {
    const f = await fixture();
    mkdirSync(join(f.src, "run"));
    writeFileSync(join(f.src, "run", "pid"), "1");
    await publishInitialWorkFolder(f.src, f.store);
    await f.syncA();
    await f.syncB();
    leaveFifo(join(f.right, "run", "pipe"));
    await f.syncB();
    rmSync(join(f.left, "run"), { recursive: true });
    writeFileSync(join(f.left, "run"), "saved");
    await f.syncA();
    await f.syncB();
    expect(readFileSync(join(f.right, "run"), "utf8")).toBe("saved");
    expect(paths(f.right)).toEqual(["run"]);
  });

  it("removes a folder whose saved copy is empty although a job left a socket and a FIFO at its top", async () => {
    const f = await fixture();
    await publishInitialWorkFolder(f.src, f.store);
    await f.syncA();
    leaveFifo(join(f.left, "queue"));
    leaveSocket(join(f.left, "job.sock"));
    expect(await retireEmptyGuestFolder(f.left, f.state)).toBe(true);
    expect((await f.store.head())?.state).toBe("tombstone");
    expect(existsSync(f.left)).toBe(false);
  });

  it("keeps a file a job writes where a FIFO stood while the folder is being removed", async () => {
    const f = await fixture();
    await publishInitialWorkFolder(f.src, f.store);
    await f.syncA();
    const queue = join(f.left, "queue");
    leaveFifo(queue);
    const served = globalThis.fetch;
    let replaced = false;
    vi.stubGlobal("fetch", async (url: string, options: RequestInit) => {
      if (!replaced && new URL(url).pathname.includes("/ranges/")) {
        replaced = true;
        rmSync(queue);
        writeFileSync(queue, "results");
      }
      return served(url, options);
    });
    await expect(retireEmptyGuestFolder(f.left, f.state)).rejects.toHaveProperty("code", "ENOTEMPTY");
    expect(replaced).toBe(true);
    expect(readFileSync(queue, "utf8")).toBe("results");
    expect((await f.store.head())?.state).toBe("live");
  });

  it.each([
    {
      kept: "its saved copy still has a file",
      prepare: (left: string) => rmSync(join(left, "report")),
      saved: "saved",
      left: ["queue"],
    },
    {
      kept: "a file stands beside them",
      prepare: (left: string) => writeFileSync(join(left, "report"), "unsaved"),
      saved: undefined,
      left: ["queue", "report"],
    },
  ])("keeps a FIFO and refuses to remove the folder when $kept", async ({ prepare, saved, left }) => {
    const f = await fixture();
    if (saved) writeFileSync(join(f.src, "report"), saved);
    await publishInitialWorkFolder(f.src, f.store);
    await f.syncA();
    prepare(f.left);
    leaveFifo(join(f.left, "queue"));
    await expect(retireEmptyGuestFolder(f.left, f.state)).rejects.toHaveProperty("code", "ENOTEMPTY");
    expect((await f.store.head())?.state).toBe("live");
    expect(paths(f.left)).toEqual(left);
  });

  it("refuses a branch whose remote file bytes do not match the published hash, preserving the resident copy", async () => {
    const f = await fixture();
    writeFileSync(join(f.src, "out"), "old");
    await publishInitialWorkFolder(f.src, f.store);
    await f.syncA();
    await f.syncB();
    writeFileSync(join(f.left, "out"), "changed");
    const x = await f.syncA();
    const remote = await f.store.tree(x.manifest);
    const entry = remote.entries.get("out");
    if (entry?.kind !== "file") throw Error("No file");
    const id = (await f.store.leaves(entry.contents, "chunks").next()).value;
    const k = [...f.objects.keys()].find((v) => v.endsWith("/blobs/" + id));
    if (!k) throw Error("No chunk");
    f.objects.get(k)!.bytes = Buffer.from("invalid");
    await expect(f.syncB()).rejects.toThrow("checksum");
    expect(readFileSync(join(f.right, "out"), "utf8")).toBe("old");
  });
});

it("preserves a member’s final local edit before releasing only their guest checkout", async () => {
  const f = await fixture();
  const guest = join(f.dir, "Shared");
  const grant = await f.grant("cmp_member", "project-" + folderHash(guest));
  const store = new FolderStore(grant, () => {});
  writeFileSync(join(f.src, "notes"), "before");
  await publishInitialWorkFolder(f.src, store);
  await syncFolder({ path: guest, grant }, f.state, undefined, undefined, f.dir);
  writeFileSync(join(guest, "notes"), "final unsaved member edit");
  await expect(
    releaseGuestProject(
      guest,
      f.state,
      grant.baseUrl,
      grant.guestId,
      () => {
        throw new Error("open process");
      },
      f.dir,
    ),
  ).rejects.toThrow("open process");
  expect(readFileSync(join(guest, "notes"), "utf8")).toBe("final unsaved member edit");
  const old = await store.head();
  await releaseGuestProject(guest, f.state, grant.baseUrl, grant.guestId, () => {}, f.dir);
  expect(existsSync(guest)).toBe(false);
  expect((await store.head())?.state).toBe("live");
  expect((await store.head())?.revision).not.toBe(old?.revision);
  const restored = join(f.dir, "other-computer");
  await syncFolder({ path: restored, grant }, join(f.dir, "separate-state"), undefined, undefined, f.dir);
  expect(readFileSync(join(restored, "notes"), "utf8")).toBe("final unsaved member edit");
  await releaseGuestProject(guest, f.state, grant.baseUrl, grant.guestId, () => {}, f.dir);
});
