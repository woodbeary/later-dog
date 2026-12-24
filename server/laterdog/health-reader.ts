import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { homeLogReader } from "../routes/home-log.ts";
import { PASS, type RouteHandler } from "../routes/table.ts";
import { parseDiagnosticsQuery, readDiagnostics } from "./diagnostics-journal.ts";

export const HEALTH_READER_FILE = "health-reader.json";
export const REFUSED_BUNDLES_FILE = "pushed-code-failed.json";
export const HEALTH_READER_KEY_PATH = "/api/health-reader/key";
export const HEALTH_SCHEME = "Health";
export const HEALTH_READS = new Set(["/api/health", "/api/diagnostics"]);
const KEY = /^hr_[A-Za-z0-9_-]{43}$/;

export interface HealthReaderDeps {
  dir(): string | null;
  health(): Promise<{ pid: number; safeMode?: boolean; cloudHomeBuild?: unknown }>;
  now?(): number;
}

type Json = (res: ServerResponse, status: number, body: unknown) => void;

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function presentedKey(header: string | string[] | undefined): string | null {
  const value = Array.isArray(header) ? header[0] : header;
  const match = /^Health\s+(\S+)$/.exec(value ?? "");
  return match && KEY.test(match[1]!) ? match[1]! : null;
}

async function storedHash(dir: string): Promise<string | null> {
  try {
    const kept = JSON.parse(await readFile(join(dir, HEALTH_READER_FILE), "utf8")) as { sha256?: unknown };
    return typeof kept.sha256 === "string" && /^[0-9a-f]{64}$/.test(kept.sha256) ? kept.sha256 : null;
  } catch {
    return null;
  }
}

export async function refusedBundles(dir: string): Promise<string[]> {
  try {
    const kept = JSON.parse(await readFile(join(dir, REFUSED_BUNDLES_FILE), "utf8")) as { hashes?: unknown };
    return Array.isArray(kept.hashes) ? kept.hashes.filter((hash): hash is string => typeof hash === "string").map((hash) => hash.slice(0, 16)) : [];
  } catch {
    return [];
  }
}

export async function keyMatches(dir: string, key: string): Promise<boolean> {
  const hash = await storedHash(dir);
  if (!hash) return false;
  return timingSafeEqual(Buffer.from(sha256(key), "hex"), Buffer.from(hash, "hex"));
}

export async function mintHealthReaderKey(dir: string, now = Date.now()): Promise<string> {
  const key = `hr_${randomBytes(32).toString("base64url")}`;
  await mkdir(dir, { recursive: true });
  const file = join(dir, HEALTH_READER_FILE);
  await writeFile(`${file}.next`, JSON.stringify({ sha256: sha256(key), createdAt: new Date(now).toISOString() }), { mode: 0o600 });
  await rename(`${file}.next`, file);
  return key;
}

export async function revokeHealthReaderKey(dir: string): Promise<void> {
  await rm(join(dir, HEALTH_READER_FILE), { force: true });
}

export function createHealthReader(deps: HealthReaderDeps) {
  return {
    async serve(req: IncomingMessage, res: ServerResponse, method: string, path: string, url: URL, json: Json): Promise<boolean> {
      const header = req.headers.authorization;
      const value = Array.isArray(header) ? header[0] : header;
      if (!value || !/^Health\s/.test(value)) return false;
      const dir = deps.dir();
      const key = presentedKey(header);
      if (!dir || !key || !(await keyMatches(dir, key))) {
        json(res, 401, { error: "This health reader key is not this home's." });
        return true;
      }
      if (method !== "GET" || !HEALTH_READS.has(path)) {
        json(res, 403, { error: "A health reader key reads only /api/health and /api/diagnostics." });
        return true;
      }
      if (path === "/api/health") {
        const health = await deps.health();
        json(res, 200, { app: "laterdog", pid: health.pid, ...(health.safeMode === undefined ? {} : { safeMode: health.safeMode }), ...(health.cloudHomeBuild ? { cloudHomeBuild: health.cloudHomeBuild } : {}), refusedBundles: await refusedBundles(dir) });
        return true;
      }
      const query = parseDiagnosticsQuery(url.searchParams, deps.now?.() ?? Date.now());
      if (typeof query === "string") {
        json(res, 400, { error: query });
        return true;
      }
      const entries = await readDiagnostics(dir, query);
      res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
      res.end(JSON.stringify({ entries }));
      return true;
    },
  };
}

export function createHealthReaderKeyRoutes({ dir }: { dir(): string | null }): RouteHandler {
  return async ({ res, path, method, auth, json }) => {
    if (path !== HEALTH_READER_KEY_PATH) return PASS;
    const folder = dir();
    if (!folder) return json(res, 404, { error: "Only a later.dog Cloud home has a health reader key." });
    if (!homeLogReader(auth)) return json(res, 403, { error: "Only the owner of this Cloud can make or remove its health reader key." });
    if (method === "POST") return json(res, 201, { key: await mintHealthReaderKey(folder) });
    if (method === "DELETE") {
      await revokeHealthReaderKey(folder);
      return json(res, 200, { removed: true });
    }
    return json(res, 405, { error: "POST or DELETE" });
  };
}
