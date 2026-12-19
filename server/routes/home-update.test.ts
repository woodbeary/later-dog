import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import { json, readBody } from "../harness/http.ts";
import { createHomeUpdate, RELEASE_ASKS_EVERY_MS, WAITING_ASKS } from "../laterdog/home-update.ts";
import type { RequestAuth } from "../request-auth.ts";
import { createHomeUpdateRoutes, HOME_UPDATE_PATH, HOME_UPDATE_RESTART_PATH } from "./home-update.ts";
import { dispatchRoutes } from "./table.ts";

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
});

const OWNER = { kind: "session", via: "cookie", scopes: ["admin", "client"], session: {} } as unknown as RequestAuth;
const GUEST = { kind: "session", via: "cookie", scopes: ["client"], session: {} } as unknown as RequestAuth;

async function serve({ auth = OWNER, cloud = true, waiting = true, working = ["Rex", "Pepper"] } = {}) {
  let at = 5_000_000;
  const held: string[] = [];
  const update = createHomeUpdate({ now: () => at, hold: (holder) => { held.push(holder); } });
  if (waiting) for (let ask = 0; ask < WAITING_ASKS; ask += 1) { at += RELEASE_ASKS_EVERY_MS; update.activityAsked(); }
  const routes = [createHomeUpdateRoutes({ update: () => (cloud ? update : null), working: () => working })];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const handled = await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody });
    if (!handled) json(res, 404, { from: "inline routes" });
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, held, update };
}

const read = async (response: Response) => ({ status: response.status, body: await response.json() });

describe("the owner's view of a waiting update", () => {
  it("tells the owner an update waits and which dogs are working", async () => {
    const { base } = await serve();
    expect(await read(await fetch(`${base}${HOME_UPDATE_PATH}`))).toEqual({ status: 200, body: { waiting: true, restarting: false, working: ["Rex", "Pepper"] } });
  });

  it("tells anyone else, and a later.dog with no Cloud home, that nothing waits", async () => {
    const quiet = { status: 200, body: { waiting: false, restarting: false, working: [] } };
    expect(await read(await fetch(`${(await serve({ auth: GUEST })).base}${HOME_UPDATE_PATH}`))).toEqual(quiet);
    expect(await read(await fetch(`${(await serve({ cloud: false })).base}${HOME_UPDATE_PATH}`))).toEqual(quiet);
  });

  it("restarts on the owner's ask, holding new turns", async () => {
    const { base, held, update } = await serve();
    expect(await read(await fetch(`${base}${HOME_UPDATE_RESTART_PATH}`, { method: "POST" }))).toEqual({ status: 202, body: { restarting: true } });
    expect(held).toHaveLength(1);
    expect(update.answer({ busy: true, restartCuts: true, nextAt: null }).restartCuts).toBe(false);
  });

  it("refuses a restart from anyone but the owner", async () => {
    const { base, held } = await serve({ auth: GUEST });
    expect((await fetch(`${base}${HOME_UPDATE_RESTART_PATH}`, { method: "POST" })).status).toBe(403);
    expect(held).toEqual([]);
  });

  it("refuses a restart when nothing waits", async () => {
    const { base, held } = await serve({ waiting: false });
    expect((await fetch(`${base}${HOME_UPDATE_RESTART_PATH}`, { method: "POST" })).status).toBe(409);
    expect(held).toEqual([]);
  });

  it("answers only its own paths and methods", async () => {
    const { base } = await serve();
    expect((await fetch(`${base}${HOME_UPDATE_RESTART_PATH}`)).status).toBe(405);
    expect((await fetch(`${base}${HOME_UPDATE_PATH}`, { method: "POST" })).status).toBe(405);
    expect((await fetch(`${base}/api/home/other`)).status).toBe(404);
  });
});
