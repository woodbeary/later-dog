import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { boxDogHome, boxGuestId } from "./box-machine.ts";
import { COMPUTER_UNCHECKED_TEXT, ComputerJobs } from "./computer-jobs.ts";
import { setBoxScreen, setBoxWork, useBoxScreens } from "./box-screen.ts";
import {
  ComputersApiError,
  ComputersClient,
  type BoxDogPlacement,
  type BoxPlacements,
  type ComputersConnection,
} from "./cloud-computers.ts";
import {
  DogPlacementCache,
  HEAVY_DOG_PROMOTE_BYTES,
  TIER0_POOL_ENV,
  chooseExecutionTier,
  dogPlacementCache,
  escalateReason,
  poolFastPathEnabled,
  resetDogPlacementCache,
  resolveDogExecution,
} from "./dog-runtime.ts";

const KEY = `ldc_${"a".repeat(44)}`;
const sha256 = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");

describe("three-tier execution policy", () => {
  it("keeps Tier-0 pool opt-in by default and parses env flags cleanly", () => {
    expect(poolFastPathEnabled({})).toBe(false);
    expect(poolFastPathEnabled({ [TIER0_POOL_ENV]: "0" })).toBe(false);
    expect(poolFastPathEnabled({ [TIER0_POOL_ENV]: "false" })).toBe(false);
    expect(poolFastPathEnabled({ [TIER0_POOL_ENV]: "1" })).toBe(true);
    expect(poolFastPathEnabled({ [TIER0_POOL_ENV]: "TRUE" })).toBe(true);
    expect(poolFastPathEnabled({ [TIER0_POOL_ENV]: " yes " })).toBe(true);
    expect(poolFastPathEnabled({ [TIER0_POOL_ENV]: "on" })).toBe(true);
    expect(poolFastPathEnabled({ [TIER0_POOL_ENV]: "1" }, false)).toBe(false);
    expect(poolFastPathEnabled({}, true)).toBe(true);
  });

  it("selects Tier-2 dedicated for explicit placement, heavy saved bytes, repository, or explicit request", () => {
    expect(chooseExecutionTier({
      dog: "dog-heavy",
      placement: { dog: "dog-heavy", tier: "dedicated", computerId: "cmp_dedicated01" },
      poolFastPathEnabled: true,
      workOnSharedBox: true,
    })).toEqual({
      tier: "dedicated",
      reason: "placement_dedicated",
      computerId: "cmp_dedicated01",
    });

    expect(chooseExecutionTier({
      dog: "dog-1",
      savedBytes: HEAVY_DOG_PROMOTE_BYTES,
      poolFastPathEnabled: true,
    })).toEqual({
      tier: "dedicated",
      reason: "heavy_disk",
      shouldPromote: true,
    });

    expect(chooseExecutionTier({
      dog: "dog-1",
      savedBytes: HEAVY_DOG_PROMOTE_BYTES - 1,
    })).toEqual({
      tier: "shared",
      reason: "shared_box_default",
    });

    expect(chooseExecutionTier({
      dog: "dog-1",
      placement: { dog: "dog-1", tier: "shared", shard: 2, diskBytes: HEAVY_DOG_PROMOTE_BYTES + 1024 },
    })).toEqual({
      tier: "dedicated",
      reason: "heavy_disk",
      shouldPromote: true,
    });

    expect(chooseExecutionTier({
      dog: "dog-1",
      dedicatedRequested: true,
      poolFastPathEnabled: true,
    })).toEqual({
      tier: "dedicated",
      reason: "dedicated_requested",
    });

    expect(chooseExecutionTier({
      dog: "dog-1",
      hasRepository: true,
      workOnSharedBox: true,
      poolFastPathEnabled: true,
    })).toEqual({
      tier: "dedicated",
      reason: "repository",
      shouldPromote: true,
    });

    expect(chooseExecutionTier({
      dog: "dog-missing-id",
      placement: { dog: "dog-missing-id", tier: "dedicated" },
    })).toEqual({
      tier: "shared",
      reason: "shared_box_default",
    });
  });

  it("keeps a heavy dog that has a box of its own on the box routes, not on a second computer", async () => {
    const own: BoxDogPlacement = { dog: "dog-moved", tier: "dedicated", diskBytes: HEAVY_DOG_PROMOTE_BYTES * 2 };
    const cache = new DogPlacementCache();
    const client = { api: "https://computers.test", boxPlacements: async (): Promise<BoxPlacements> => ({ dogs: {}, placements: { "dog-moved": own }, promotionCandidates: [] }) };

    const resolved = await resolveDogExecution({ dog: "dog-moved", client, cache, workOnSharedBox: true, needsShell: true, statelessTurn: false });

    expect(resolved.target).toBe("shared");
    expect(resolved.dedicatedComputerId).toBeUndefined();
  });

  it("selects Tier-0 pool only when enabled and completely stateless, falling back to Tier-1 shared otherwise", () => {
    expect(chooseExecutionTier({
      dog: "dog-light",
      poolFastPathEnabled: true,
      statelessTurn: true,
    })).toEqual({
      tier: "pool",
      reason: "pool_fast_path",
    });

    expect(chooseExecutionTier({
      dog: "dog-light",
      poolFastPathEnabled: false,
      statelessTurn: true,
    })).toEqual({
      tier: "shared",
      reason: "shared_box_default",
    });

    expect(chooseExecutionTier({
      dog: "dog-light",
      poolFastPathEnabled: true,
      statelessTurn: false,
      placement: { dog: "dog-light", tier: "shared", shard: 1 },
    })).toEqual({
      tier: "shared",
      reason: "shared_box_default",
      shard: 1,
    });

    expect(chooseExecutionTier({ dog: "dog-1", poolFastPathEnabled: true, hasActiveBoxScreen: true })).toEqual({ tier: "shared", reason: "screen_on_box" });
    expect(chooseExecutionTier({ dog: "dog-1", poolFastPathEnabled: true, needsBrowser: true })).toEqual({ tier: "shared", reason: "browser_required" });
    expect(chooseExecutionTier({ dog: "dog-1", poolFastPathEnabled: true, needsShell: true })).toEqual({ tier: "shared", reason: "shell_required" });
    expect(chooseExecutionTier({ dog: "dog-1", poolFastPathEnabled: true, needsFileState: true })).toEqual({ tier: "shared", reason: "file_state_required" });
    expect(chooseExecutionTier({ dog: "dog-1", poolFastPathEnabled: true, hasWorkFolder: true })).toEqual({ tier: "shared", reason: "work_folder_required" });
  });

  it("escalates cleanly from Tier-0 to Tier-1 and Tier-0/1 to Tier-2", () => {
    expect(escalateReason("pool", { kind: "browser" })).toMatchObject({ from: "pool", to: "shared", trigger: "browser" });
    expect(escalateReason("pool", { kind: "shell" })).toMatchObject({ from: "pool", to: "shared", trigger: "shell" });
    expect(escalateReason("pool", { kind: "file_state" })).toMatchObject({ from: "pool", to: "shared", trigger: "file_state" });
    expect(escalateReason("pool", { kind: "work_folder" })).toMatchObject({ from: "pool", to: "shared", trigger: "work_folder" });
    expect(escalateReason("pool", { kind: "disk_bytes", bytes: 50 * 1024 * 1024 })).toMatchObject({ from: "pool", to: "shared", trigger: "disk_bytes" });
    expect(escalateReason("pool", { kind: "disk_bytes", bytes: HEAVY_DOG_PROMOTE_BYTES })).toMatchObject({ from: "pool", to: "dedicated", trigger: "disk_bytes" });
    expect(escalateReason("pool", { kind: "repository", repository: "acme/web" })).toMatchObject({ from: "pool", to: "dedicated", trigger: "repository" });
    expect(escalateReason("pool", { kind: "heavy_build" })).toMatchObject({ from: "pool", to: "dedicated", trigger: "heavy_build" });

    expect(escalateReason("shared", { kind: "browser" })).toBeNull();
    expect(escalateReason("shared", { kind: "shell" })).toBeNull();
    expect(escalateReason("shared", { kind: "file_state" })).toBeNull();
    expect(escalateReason("shared", { kind: "work_folder" })).toBeNull();
    expect(escalateReason("shared", { kind: "disk_bytes", bytes: HEAVY_DOG_PROMOTE_BYTES - 1 })).toBeNull();
    expect(escalateReason("shared", { kind: "disk_bytes", bytes: HEAVY_DOG_PROMOTE_BYTES })).toMatchObject({ from: "shared", to: "dedicated", trigger: "disk_bytes" });
    expect(escalateReason("shared", { kind: "repository", repository: "acme/web" })).toMatchObject({ from: "shared", to: "dedicated", trigger: "repository" });
    expect(escalateReason("shared", { kind: "heavy_build" })).toMatchObject({ from: "shared", to: "dedicated", trigger: "heavy_build" });

    expect(escalateReason("dedicated", { kind: "browser" })).toBeNull();
    expect(escalateReason("dedicated", { kind: "repository", repository: "acme/web" })).toBeNull();
    expect(escalateReason("dedicated", { kind: "disk_bytes", bytes: 10 * 1024 ** 3 })).toBeNull();
  });
});

describe("DogPlacementCache", () => {
  it("caches placements for TTL, coalesces concurrent reads, and updates via notePlacement", async () => {
    let now = 1_000;
    let calls = 0;
    let payload: BoxPlacements = {
      dogs: { "dog-shared": 0 },
      placements: {
        "dog-heavy": { dog: "dog-heavy", tier: "dedicated", computerId: "cmp_heavy01", promotedReason: "disk_threshold", updatedAt: 1_000 },
      },
      promotionCandidates: [],
    };
    const client = {
      api: "https://cloud.example/v1",
      async boxPlacements() {
        calls += 1;
        await new Promise((resolve) => setTimeout(resolve, 10));
        return payload;
      },
    };
    const cache = new DogPlacementCache({ ttlMs: 5_000, errorBackoffMs: 10_000, now: () => now });

    const [a, b, c] = await Promise.all([
      cache.get(client, "dog-heavy"),
      cache.get(client, "dog-shared"),
      cache.get(client, "dog-unknown"),
    ]);
    expect(calls).toBe(1);
    expect(a).toMatchObject({ dog: "dog-heavy", tier: "dedicated", computerId: "cmp_heavy01" });
    expect(b).toEqual({ dog: "dog-shared", tier: "shared", shard: 0 });
    expect(c).toBeNull();

    now += 4_000;
    expect(await cache.get(client, "dog-heavy")).toMatchObject({ computerId: "cmp_heavy01" });
    expect(calls).toBe(1);

    cache.notePlacement(client.api, { dog: "dog-shared", tier: "dedicated", computerId: "cmp_new02" });
    expect(await cache.get(client, "dog-shared")).toMatchObject({ tier: "dedicated", computerId: "cmp_new02" });
    expect(calls).toBe(1);

    now += 6_000;
    payload = { ...payload, placements: { ...payload.placements, "dog-heavy": { dog: "dog-heavy", tier: "dedicated", computerId: "cmp_heavy02" } } };
    expect(await cache.get(client, "dog-heavy")).toMatchObject({ computerId: "cmp_heavy02" });
    expect(calls).toBe(2);
  });

  it("fails open on 404 from older Workers and respects backoff and stale fallback on 5xx", async () => {
    let now = 10_000;
    let calls = 0;
    let mode: "404" | "ok" | "500" = "404";
    const client = {
      api: "https://older.example/v1",
      async boxPlacements(): Promise<BoxPlacements> {
        calls += 1;
        if (mode === "404") throw new ComputersApiError("No such endpoint.", 404, "not_found");
        if (mode === "500") throw new ComputersApiError("Internal error", 500, "internal");
        return {
          dogs: {},
          placements: { "dog-1": { dog: "dog-1", tier: "dedicated", computerId: "cmp_ok01" } },
          promotionCandidates: [],
        };
      },
    };
    const cache = new DogPlacementCache({ ttlMs: 5_000, errorBackoffMs: 20_000, now: () => now });

    expect(await cache.get(client, "dog-1")).toBeNull();
    expect(cache.isUnsupported(client.api)).toBe(true);
    expect(calls).toBe(1);

    now += 10_000;
    expect(await cache.get(client, "dog-1")).toBeNull();
    expect(calls).toBe(1);

    now += 15_000;
    mode = "ok";
    expect(await cache.get(client, "dog-1")).toMatchObject({ computerId: "cmp_ok01" });
    expect(cache.isUnsupported(client.api)).toBe(false);
    expect(calls).toBe(2);

    now += 10_000;
    mode = "500";
    expect(await cache.get(client, "dog-1")).toMatchObject({ computerId: "cmp_ok01" });
    expect(calls).toBe(3);
  });

  it("keeps unpromoted heavy shared dogs on PersonalBox instead of splitting data", async () => {
    const cache = new DogPlacementCache();
    const client = {
      api: "https://split-guard.example/v1",
      async boxPlacements(): Promise<BoxPlacements> {
        return {
          dogs: { "dog-heavy": 0 },
          placements: { "dog-heavy": { dog: "dog-heavy", tier: "shared", shard: 0, diskBytes: HEAVY_DOG_PROMOTE_BYTES + 1 } },
          promotionCandidates: [{ dog: "dog-heavy", bytes: HEAVY_DOG_PROMOTE_BYTES + 1 }],
        };
      },
    };
    const resolved = await resolveDogExecution({
      dog: "dog-heavy",
      client,
      cache,
      workOnSharedBox: true,
      hasActiveBoxScreen: true,
      needsShell: true,
      statelessTurn: false,
    });
    expect(resolved.decision).toMatchObject({ tier: "dedicated", reason: "heavy_disk", shouldPromote: true });
    expect(resolved.target).toBe("shared");
    expect(resolved.promotionNeeded).toBe(true);
  });
});

describe("ComputersClient placements and artifacts methods", () => {
  let dir = "";
  let connection: ComputersConnection;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "laterdog-p3-client-"));
    writeFileSync(join(dir, "computers-key"), `${KEY}\n`, { mode: 0o600 });
    connection = { api: "https://cloud.example.test/v1", keyFile: join(dir, "computers-key"), source: "file" };
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("reads boxPlacements and validates responses", async () => {
    const calls: Array<{ method: string; url: string; body: unknown }> = [];
    const fetchImpl = (async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = String(input);
      calls.push({ method: init.method ?? "GET", url, body: init.body });
      if (url.endsWith("/box/placements")) {
        return new Response(JSON.stringify({
          dogs: { "dog-a": 0, "dog-b": 1 },
          placements: [
            { dog: "dog-b", tier: "dedicated", computerId: "cmp_b1", diskBytes: 2_000_000_000, promotedReason: "disk_threshold", updatedAt: 100 },
          ],
          heavyThresholdBytes: HEAVY_DOG_PROMOTE_BYTES,
          promotionCandidates: ["dog-a"],
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const client = new ComputersClient(connection, { fetch: fetchImpl });
    const placements = await client.boxPlacements();
    expect(placements.dogs).toEqual({ "dog-a": 0, "dog-b": 1 });
    expect(placements.placements["dog-b"]).toMatchObject({ tier: "dedicated", computerId: "cmp_b1" });
    expect(placements.promotionCandidates).toEqual([{ dog: "dog-a" }]);

  });

  it("lists, uploads, downloads, and deletes cold-blob artifacts with strict client validation", async () => {
    const store = new Map<string, { bytes: Buffer; contentType: string; etag: string; sha256?: string }>();
    const fetchImpl = (async (input: string | URL | Request, init: RequestInit = {}) => {
      const url = new URL(String(input));
      const method = init.method ?? "GET";
      const headers = new Headers(init.headers);
      if (method === "GET" && url.pathname === "/v1/artifacts/dog-1") {
        const objects = [...store.entries()].map(([path, item]) => ({
          path,
          bytes: item.bytes.length,
          uploadedAt: "2026-12-21T00:00:00.000Z",
          etag: item.etag,
          contentType: item.contentType,
          ...(item.sha256 ? { sha256: item.sha256 } : {}),
        }));
        return new Response(JSON.stringify({
          dog: "dog-1",
          objects,
          totalBytes: objects.reduce((s, o) => s + o.bytes, 0),
          truncated: false,
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      const match = /^\/v1\/artifacts\/dog-1\/(.+)$/.exec(url.pathname);
      if (match) {
        const path = match[1]!.split("/").map(decodeURIComponent).join("/");
        if (method === "PUT") {
          const bytes = Buffer.from(await new Response(init.body ?? null).arrayBuffer());
          const contentType = headers.get("content-type") ?? "application/octet-stream";
          const digest = headers.get("x-laterdog-sha256") ?? undefined;
          const etag = `e-${bytes.length}`;
          store.set(path, { bytes, contentType, etag, sha256: digest });
          return new Response(JSON.stringify({ dog: "dog-1", path, bytes: bytes.length, etag, contentType, ...(digest ? { sha256: digest } : {}) }), {
            status: 201,
            headers: { "content-type": "application/json" },
          });
        }
        if (method === "GET") {
          const found = store.get(path);
          if (!found) return new Response(JSON.stringify({ error: { code: "artifact_not_found", message: "missing" } }), { status: 404 });
          return new Response(found.bytes, {
            status: 200,
            headers: {
              "content-type": found.contentType,
              "content-length": String(found.bytes.length),
              etag: `"${found.etag}"`,
              ...(found.sha256 ? { "x-laterdog-sha256": found.sha256 } : {}),
            },
          });
        }
        if (method === "DELETE") {
          store.delete(path);
          return new Response(JSON.stringify({ deleted: true, dog: "dog-1", path }), { status: 200, headers: { "content-type": "application/json" } });
        }
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const client = new ComputersClient(connection, { fetch: fetchImpl });
    const bytes = new Uint8Array([10, 20, 30, 40]);
    const digest = sha256(bytes);

    const uploaded = await client.putArtifact("dog-1", "exports/report 1.pdf", bytes, "application/pdf", { sha256: digest });
    expect(uploaded).toEqual({
      dog: "dog-1",
      path: "exports/report 1.pdf",
      bytes: 4,
      etag: "e-4",
      contentType: "application/pdf",
      sha256: digest,
    });

    const streamBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("stream-data"));
        controller.close();
      },
    });
    const streamed = await client.putArtifact("dog-1", "exports/stream.txt", streamBody, "text/plain");
    expect(streamed.bytes).toBe(11);

    const listed = await client.listArtifacts("dog-1");
    expect(listed.objects).toHaveLength(2);
    expect(listed.totalBytes).toBe(15);

    const downloaded = await client.getArtifact("dog-1", "exports/report 1.pdf");
    expect(downloaded).toEqual({
      bytes: Buffer.from(bytes),
      contentType: "application/pdf",
      etag: '"e-4"',
      sha256: digest,
    });
    expect(await client.getArtifact("dog-1", "exports/missing.pdf")).toBeNull();
    await expect(client.getArtifact("dog-1", "exports/report 1.pdf", { maxBytes: 2 })).rejects.toMatchObject({ httpStatus: 413, code: "artifact_too_large" });

    expect(await client.deleteArtifact("dog-1", "exports/report 1.pdf")).toBe(true);
    expect(await client.getArtifact("dog-1", "exports/report 1.pdf")).toBeNull();

    await expect(client.putArtifact("dog-1", "../escape.bin", bytes)).rejects.toMatchObject({ status: 400 });
    await expect(client.putArtifact("dog-1", "/abs.bin", bytes)).rejects.toMatchObject({ status: 400 });
    await expect(client.putArtifact("dog-1", "bad\0path", bytes)).rejects.toMatchObject({ status: 400 });
    await expect(client.putArtifact("dog-1", "ok.bin", bytes, "application/octet-stream", { sha256: "short" })).rejects.toMatchObject({ status: 400 });
    await expect(client.getArtifact("bad/dog", "ok.bin")).rejects.toMatchObject({ status: 400 });
  });
});

describe("server/computers.ts three-tier routing integration", () => {
  let server: Server;
  let port = 0;
  let dir = "";
  let computers: typeof import("../computers.ts");
  let placementsMode: "404" | "500" | "shared" | "dedicated" = "404";
  let computerReadFails = false;
  const fleet = new Map<string, { id: string; name: string; state: string; size?: string }>();
  const requests: Array<{ method: string; path: string }> = [];

  beforeAll(async () => {
    server = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      requests.push({ method: req.method ?? "GET", path: url.pathname });
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
      };
      if (url.pathname === "/v1/box/placements") {
        if (placementsMode === "404") return send(404, { error: { code: "not_found", message: "No such endpoint." } });
        if (placementsMode === "500") return send(500, { error: { code: "internal", message: "The service failed." } });
        const placements: Record<string, BoxDogPlacement> = placementsMode === "dedicated"
          ? { "dog-promoted": { dog: "dog-promoted", tier: "dedicated", computerId: "cmp_promoted99", promotedReason: "disk_threshold", updatedAt: Date.now() } }
          : { "dog-promoted": { dog: "dog-promoted", tier: "shared", shard: 0, diskBytes: HEAVY_DOG_PROMOTE_BYTES + 100 } };
        return send(200, { dogs: { "dog-promoted": 0 }, placements, heavyThresholdBytes: HEAVY_DOG_PROMOTE_BYTES, promotionCandidates: [] });
      }
      if (url.pathname === "/v1/computers" && req.method === "GET") {
        return send(200, { computers: [...fleet.values()] });
      }
      const match = /^\/v1\/computers\/(cmp_[\w-]+)(?:\/(\w+))?$/.exec(url.pathname);
      if (match) {
        const [, id, action] = match;
        if (computerReadFails && !action && req.method === "GET") return send(500, { error: { code: "internal", message: "The service failed." } });
        const found = fleet.get(id!);
        if (!found) return send(404, { error: { code: "not_found", message: "No such computer." } });
        if (!action && req.method === "GET") return send(200, { computer: found });
        if (action === "wake" && req.method === "POST") {
          found.state = "running";
          return send(200, { computer: found });
        }
        if (action === "exec" && req.method === "POST") {
          const cmd = JSON.parse(raw).command as string;
          return send(200, { exitCode: 0, stdout: `dedicated:${found.id}:${cmd}`, stderr: "" });
        }
      }
      return send(404, { error: { code: "not_found", message: "No such endpoint." } });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as { port: number }).port;
    dir = mkdtempSync(join(tmpdir(), "laterdog-p3-computers-"));
    writeFileSync(join(dir, "key"), `${KEY}\n`, { mode: 0o600 });
    vi.stubEnv("LATERDOG_COMPUTERS_API", `http://127.0.0.1:${port}/v1`);
    vi.stubEnv("LATERDOG_COMPUTERS_KEY_FILE", join(dir, "key"));
    computers = await import("../computers.ts");
  });

  beforeEach(() => {
    fleet.clear();
    requests.length = 0;
    placementsMode = "404";
    computerReadFails = false;
    useBoxScreens(undefined);
    resetDogPlacementCache();
    dogPlacementCache.invalidate();
    vi.stubEnv(TIER0_POOL_ENV, "");
  });

  afterAll(async () => {
    useBoxScreens(undefined);
    resetDogPlacementCache();
    vi.unstubAllEnvs();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  });

  it("fails open to PersonalBox on older Workers returning 404 for /v1/box/placements", async () => {
    const screensFile = join(dir, "screens-404.json");
    useBoxScreens(screensFile);
    setBoxWork(screensFile, "dog-promoted", true);

    const engine = await computers.engineComputer("dog-promoted");
    expect(engine.box.computerId).toBe(boxGuestId("dog-promoted"));
    expect(engine.home).toBe(boxDogHome("dog-promoted"));
    expect(requests.filter((r) => r.path === "/v1/box/placements")).toHaveLength(1);

    const job = await computers.jobComputer("dog-promoted");
    expect(job.state === "running" && job.box.computerId).toBe(boxGuestId("dog-promoted"));
    expect(requests.filter((r) => r.path === "/v1/box/placements")).toHaveLength(1);
  });

  it("routes promoted dogs from PersonalBox to their dedicated DogComputer across engineComputer, heavyRunBox, and jobComputer", async () => {
    const screensFile = join(dir, "screens-promoted.json");
    useBoxScreens(screensFile);
    setBoxWork(screensFile, "dog-promoted", true);
    placementsMode = "dedicated";
    fleet.set("cmp_promoted99", { id: "cmp_promoted99", name: "dog-promoted-dedicated", state: "sleeping" });

    const beforeWake = await computers.jobComputer("dog-promoted");
    expect(beforeWake).toEqual({ state: "asleep" });

    const engine = await computers.engineComputer("dog-promoted");
    expect(engine.box.computerId).toBe("cmp_promoted99");
    expect(engine.home).toBeUndefined();
    expect(await engine.box.exec("pwd", 5_000)).toEqual({ ok: true, exitCode: 0, stdout: "dedicated:cmp_promoted99:pwd", stderr: "" });

    const afterWake = await computers.jobComputer("dog-promoted");
    expect(afterWake.state === "running" && afterWake.box.computerId).toBe("cmp_promoted99");

    const heavy = await computers.heavyRunBox("dog-promoted");
    expect(heavy.box.computerId).toBe("cmp_promoted99");
  });

  it("falls back safely to PersonalBox if a promoted dedicated computer was deleted", async () => {
    const screensFile = join(dir, "screens-deleted.json");
    useBoxScreens(screensFile);
    setBoxWork(screensFile, "dog-promoted", true);
    placementsMode = "dedicated";

    const engine = await computers.engineComputer("dog-promoted");
    expect(engine.box.computerId).toBe(boxGuestId("dog-promoted"));
    expect(engine.home).toBe(boxDogHome("dog-promoted"));
  });

  const promotedWithJob = (screens: string) => {
    const screensFile = join(dir, screens);
    useBoxScreens(screensFile);
    setBoxWork(screensFile, "dog-promoted", true);
    placementsMode = "dedicated";
    fleet.set("cmp_promoted99", { id: "cmp_promoted99", name: "dog-promoted-dedicated", state: "running" });
    const jobs = new ComputerJobs(null);
    jobs.started({ id: "abcd1234", botId: "dog-promoted", threadId: "t1", command: "pnpm test", startedAt: Date.now(), durable: true, computerId: "cmp_promoted99" });
    const check = () => jobs.check({ computer: computers.jobComputer, exit: async () => null, liveness: async () => "alive", stop: async () => "alive" });
    return { jobs, check };
  };

  it("does not take a failed lookup of the dog's own computer for its removal", async () => {
    const { jobs, check } = promotedWithJob("screens-lookup-fails.json");
    await check();
    computerReadFails = true;

    expect(await computers.jobComputer("dog-promoted")).toEqual({ state: "unsure" });
    await expect(computers.engineComputer("dog-promoted")).rejects.toThrow("The service failed.");
    await expect(computers.heavyRunBox("dog-promoted")).rejects.toThrow("The service failed.");
    await check();
    await check();
    expect(jobs.unannounced()).toEqual([]);
    expect(dogPlacementCache.isUnread(`http://127.0.0.1:${port}/v1`)).toBe(false);

    placementsMode = "500";
    await check();
    await check();
    expect(jobs.unannounced()).toEqual([]);
  });

  it("does not end a job while where its dog's computer is has never been read", async () => {
    const { jobs, check } = promotedWithJob("screens-unread.json");
    placementsMode = "500";

    const seen = await computers.jobComputer("dog-promoted");
    expect(seen).toMatchObject({ state: "running", unplaced: true, box: { computerId: boxGuestId("dog-promoted") } });
    await check();
    await check();
    await check();
    expect(jobs.unannounced()).toEqual([]);
    await expect(computers.heavyRunBox("dog-promoted", { expectedId: "cmp_promoted99" })).rejects.toThrow(COMPUTER_UNCHECKED_TEXT);
  });

  it("still ends a job whose computer the service says is gone", async () => {
    const { jobs, check } = promotedWithJob("screens-really-gone.json");
    fleet.clear();
    await check();
    await check();
    expect(jobs.unannounced()).toMatchObject([{ id: "abcd1234", end: { how: "gone" } }]);
  });

  it("selects Tier-0 pool via ensureDogComputer only when LATERDOG_TIER0_POOL is enabled for stateless dogs", async () => {
    const screensFile = join(dir, "screens-pool.json");
    useBoxScreens(screensFile);
    setBoxScreen(screensFile, "dog-with-screen", true);
    setBoxWork(screensFile, "dog-with-screen", true);
    placementsMode = "404";

    vi.stubEnv(TIER0_POOL_ENV, "1");
    const pooled = await computers.ensureDogComputer("dog-stateless", { statelessTurn: true });
    expect(pooled.tier).toBe("pool");
    expect(pooled.resolution.decision).toEqual({ tier: "pool", reason: "pool_fast_path" });

    const onScreen = await computers.ensureDogComputer("dog-with-screen", { statelessTurn: true });
    expect(onScreen.tier).toBe("shared");
    expect(onScreen.tier === "shared" && onScreen.box.computerId).toBe(boxGuestId("dog-with-screen"));
  });
});
