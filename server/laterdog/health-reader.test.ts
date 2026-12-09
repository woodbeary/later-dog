import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RequestAuth } from "../request-auth.ts";
import { PASS } from "../routes/table.ts";
import { recordDiagnostic } from "./diagnostics-journal.ts";
import { createHealthReader, createHealthReaderKeyRoutes, HEALTH_READER_FILE, mintHealthReaderKey, presentedKey, REFUSED_BUNDLES_FILE, revokeHealthReaderKey } from "./health-reader.ts";

interface Answer { status: number; body: unknown }

function exchange(authorization?: string) {
  const req = { headers: authorization ? { authorization } : {} } as IncomingMessage;
  const answer: Answer = { status: 0, body: null };
  const res = {
    writeHead(status: number) { answer.status = status; return this; },
    end(text: string) { answer.body = JSON.parse(text); },
  } as unknown as ServerResponse;
  const json = (_res: ServerResponse, status: number, body: unknown) => { answer.status = status; answer.body = body; };
  return { req, res, json, answer };
}

describe("the health reader key", () => {
  let dir = "";
  beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "health-reader-")); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  const reader = () => createHealthReader({ dir: () => dir, health: async () => ({ pid: 42, cloudHomeBuild: { bundlePrefix: "0123456789abcdef", release: { id: "rel-x" } } }), now: () => Date.parse("2026-12-09T20:00:00Z") });
  const ask = async (authorization: string | undefined, method: string, path: string, search = "") => {
    const call = exchange(authorization);
    const handled = await reader().serve(call.req, call.res, method, path, new URL(`https://home.example${path}${search}`), call.json);
    return { handled, ...call.answer };
  };

  it("keeps only the key's hash and reads the home's health, the bundles it refused and its journal with it", async () => {
    const key = await mintHealthReaderKey(dir);
    expect(presentedKey(`Health ${key}`)).toBe(key);
    expect(await readFile(join(dir, HEALTH_READER_FILE), "utf8")).not.toContain(key);
    expect(await ask(`Health ${key}`, "GET", "/api/health")).toEqual({ handled: true, status: 200, body: { app: "laterdog", pid: 42, cloudHomeBuild: { bundlePrefix: "0123456789abcdef", release: { id: "rel-x" } }, refusedBundles: [] } });
    expect(readFileSync(new URL("../../deploy/laterdog/home/runtime/server-recovery.mjs", import.meta.url), "utf8")).toContain(`FAILED_PUSHED_CODE_FILE = "${REFUSED_BUNDLES_FILE}"`);
    await writeFile(join(dir, REFUSED_BUNDLES_FILE), JSON.stringify({ hashes: ["f".repeat(64)] }));
    expect((await ask(`Health ${key}`, "GET", "/api/health")).body).toMatchObject({ refusedBundles: ["ffffffffffffffff"] });
    await recordDiagnostic(dir, { at: "2026-12-09T19:00:00.000Z", source: "home", kind: "turn.failed", botId: "heloc" });
    const read = await ask(`Health ${key}`, "GET", "/api/diagnostics", "?since=24h&kind=turn.");
    expect(read.status).toBe(200);
    expect((read.body as { entries: { kind: string }[] }).entries.map((entry) => entry.kind)).toEqual(["turn.failed"]);
  });

  it("reads nothing else, changes nothing, and stops working once removed or replaced", async () => {
    const key = await mintHealthReaderKey(dir);
    expect((await ask(`Health ${key}`, "GET", "/api/bots")).status).toBe(403);
    expect((await ask(`Health ${key}`, "POST", "/api/diagnostics")).status).toBe(403);
    expect((await ask(`Health ${key}`, "GET", "/api/home-log")).status).toBe(403);
    expect((await ask(`Health hr_${"x".repeat(43)}`, "GET", "/api/health")).status).toBe(401);
    expect((await ask("Health nonsense", "GET", "/api/health")).status).toBe(401);
    expect(await ask(undefined, "GET", "/api/health")).toMatchObject({ handled: false });
    expect(await ask("Bearer abc", "GET", "/api/health")).toMatchObject({ handled: false });
    const next = await mintHealthReaderKey(dir);
    expect((await ask(`Health ${key}`, "GET", "/api/health")).status).toBe(401);
    expect((await ask(`Health ${next}`, "GET", "/api/health")).status).toBe(200);
    await revokeHealthReaderKey(dir);
    expect((await ask(`Health ${next}`, "GET", "/api/health")).status).toBe(401);
  });

  it("is made and removed only by the owner of a Cloud home", async () => {
    const route = createHealthReaderKeyRoutes({ dir: () => dir });
    const owner = { kind: "session", scopes: ["admin", "client"], via: "bearer", session: {} } as unknown as RequestAuth;
    const member = { kind: "session", scopes: ["client"], via: "bearer", session: {} } as unknown as RequestAuth;
    const call = async (auth: RequestAuth, method: string, path = "/api/health-reader/key") => {
      const { req, res, json, answer } = exchange();
      const passed = await route({ req, res, url: new URL(`https://home.example${path}`), path, method, auth, json, readBody: async () => null } as never);
      return passed === PASS ? "pass" : answer;
    };
    expect(await call(owner, "GET", "/api/other")).toBe("pass");
    expect(await call(member, "POST")).toMatchObject({ status: 403 });
    const made = await call(owner, "POST");
    expect(made).toMatchObject({ status: 201 });
    const key = ((made as Answer).body as { key: string }).key;
    expect((await ask(`Health ${key}`, "GET", "/api/health")).status).toBe(200);
    expect(await call(owner, "DELETE")).toMatchObject({ status: 200 });
    expect((await ask(`Health ${key}`, "GET", "/api/health")).status).toBe(401);
    const away = createHealthReaderKeyRoutes({ dir: () => null });
    const { req, res, json, answer } = exchange();
    await away({ req, res, url: new URL("https://home.example/api/health-reader/key"), path: "/api/health-reader/key", method: "POST", auth: owner, json, readBody: async () => null } as never);
    expect(answer.status).toBe(404);
  });
});
