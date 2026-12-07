import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { json, readBody } from "../harness/http.ts";
import type { RequestAuth } from "../request-auth.ts";
import { CLIENT_DIAGNOSTICS_PATH, CLIENT_DIAGNOSTICS_PER_HOUR, createDiagnosticsRoutes, DIAGNOSTICS_PATH } from "./diagnostics.ts";
import { dispatchRoutes } from "./table.ts";

const servers: Server[] = [];
const made: string[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => { server.closeAllConnections(); server.close(done); })));
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const owner = { kind: "session", via: "bearer", scopes: ["admin", "client"], session: {} } as unknown as RequestAuth;
const guest = { kind: "session", via: "bearer", scopes: ["client"], session: {} } as unknown as RequestAuth;
const dogTools = { kind: "session", via: "bearer", scopes: ["admin", "client"], session: {}, localTools: true } as unknown as RequestAuth;

async function serve({ dir = mkdtempSync(join(tmpdir(), "diagnostics-route-")) as string | null, now = () => Date.parse("2026-12-07T12:00:00.000Z") } = {}) {
  if (dir) made.push(dir);
  const logged: string[] = [];
  let auth = owner;
  const routes = [createDiagnosticsRoutes({ dir: () => dir, log: (line) => logged.push(line), now })];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody })) return;
    json(res, 404, { from: "inline routes" });
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    logged,
    as(next: RequestAuth) { auth = next; },
    post: (body: unknown) => fetch(`${base}${CLIENT_DIAGNOSTICS_PATH}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    get: (query = "") => fetch(`${base}${DIAGNOSTICS_PATH}${query}`),
  };
}

const drift = { source: "phone", kind: "chat.send-drift", threadId: "t1", note: "held message off by 23 px", fields: { drift: 23 }, events: [{ t: 0, e: "send" }] };

describe("the diagnostics routes", () => {
  it("keeps a phone's trace with the time it arrived, logs one line and gives it to the owner", async () => {
    const home = await serve();
    expect((await home.post(drift)).status).toBe(201);
    expect(home.logged).toEqual(["diagnostics: phone chat.send-drift; thread t1; 1 trace events; held message off by 23 px"]);
    const read = await home.get("?kind=chat.");
    expect(read.status).toBe(200);
    expect(read.headers.get("cache-control")).toBe("no-store");
    expect(await read.json()).toEqual({ entries: [{ at: "2026-12-07T12:00:00.000Z", ...drift }] });
  });

  it("lets only the owner read, never a guest or a dog's own tools", async () => {
    const home = await serve();
    for (const auth of [guest, dogTools]) {
      home.as(auth);
      expect((await home.get()).status).toBe(403);
    }
  });

  it("refuses what is not a diagnostics report and a query it cannot read", async () => {
    const home = await serve();
    expect((await home.post({ ...drift, source: "home" })).status).toBe(400);
    expect((await home.post({ kind: "chat.send-drift" })).status).toBe(400);
    expect((await home.get("?since=yesterday")).status).toBe(400);
  });

  it("takes at most a set number of reports an hour", async () => {
    let now = Date.parse("2026-12-07T12:00:00.000Z");
    const home = await serve({ now: () => now });
    for (let index = 0; index < CLIENT_DIAGNOSTICS_PER_HOUR; index += 1) expect((await home.post(drift)).status).toBe(201);
    expect((await home.post(drift)).status).toBe(429);
    now += 60 * 60_000;
    expect((await home.post(drift)).status).toBe(201);
  });

  it("is not there where no data folder is kept", async () => {
    const home = await serve({ dir: null });
    expect((await home.get()).status).toBe(404);
    expect((await home.post(drift)).status).toBe(404);
  });
});
