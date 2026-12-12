import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

import { json, readBody } from "../harness/http.ts";
import { EGRESS_LIMITS, egressSetting as liveSetting, type EgressView } from "../laterdog/mac-egress-settings.ts";
import type { RequestAuth } from "../request-auth.ts";
import { createEgressRoutes, EGRESS_HELP, EGRESS_OWNER_ONLY, egressSetting, type EgressRouteDeps } from "./egress.ts";
import { dispatchRoutes } from "./table.ts";

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
});

const offView: EgressView = { on: false, via: "cloud", mac: null, why: "off", limits: EGRESS_LIMITS };
const onView: EgressView = { on: true, via: "mac", mac: { id: "mac-1", name: "Jo's MacBook Air", online: true, ready: true }, limits: EGRESS_LIMITS };

const owner = { kind: "session", via: "bearer", scopes: ["admin", "client"] } as unknown as RequestAuth;
const guest = { kind: "session", via: "bearer", scopes: ["client"] } as unknown as RequestAuth;
const signedIn = (req: { headers: Record<string, unknown> }) => req.headers["x-fixture-guest"] ? guest : owner;
const ownerSession = (auth: RequestAuth) => auth.kind === "session" && auth.scopes.includes("admin");

async function serve(overrides: Partial<EgressRouteDeps> = {}) {
  let on = false;
  const deps: EgressRouteDeps = {
    cloudHome: true,
    isOwner: vi.fn(ownerSession),
    save: vi.fn((next: boolean) => { on = next; }),
    view: vi.fn(() => on ? onView : offView),
    ...overrides,
  };
  const routes = [createEgressRoutes(deps)];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const auth = signedIn(req);
    const handled = await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody });
    if (!handled) json(res, 404, { from: "inline routes" });
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, deps };
}

const put = (base: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${base}/api/egress`, { method: "PUT", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
const asGuest = { "x-fixture-guest": "1" };

describe("where dogs' web traffic leaves from, on a Cloud home", () => {
  it("shows the current choice, the Mac and why traffic stays in the cloud", async () => {
    const { base } = await serve();
    const response = await fetch(`${base}/api/egress`);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual(offView);
  });

  it("saves the owner's choice and answers with the new view", async () => {
    const { base, deps } = await serve();
    const response = await put(base, { on: true });
    expect(response.status).toBe(200);
    expect(deps.save).toHaveBeenCalledWith(true);
    expect(await response.json()).toEqual(onView);
    expect(await (await put(base, { on: false })).json()).toEqual(offView);
  });

  it("lets only the owner change it", async () => {
    const { base, deps } = await serve();
    const response = await put(base, { on: true }, asGuest);
    expect(response.status).toBe(403);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ error: EGRESS_OWNER_ONLY });
    expect(deps.save).not.toHaveBeenCalled();
    expect(deps.isOwner).toHaveBeenCalledWith(guest);
  });

  it("shows the owner's Mac and whether it is online to the owner only, with the same answer a change gets", async () => {
    const { base, deps } = await serve({ view: vi.fn(() => onView) });
    const read = await fetch(`${base}/api/egress`, { headers: asGuest });
    expect(read.status).toBe(403);
    const answer = await read.json();
    expect(answer).toEqual({ error: EGRESS_OWNER_ONLY });
    expect(JSON.stringify(answer)).not.toContain(onView.mac!.name);
    expect(deps.view).not.toHaveBeenCalled();
    expect(deps.isOwner).toHaveBeenCalledWith(guest);
    expect(await (await put(base, { on: false }, asGuest)).json()).toEqual(answer);
    const own = await fetch(`${base}/api/egress`);
    expect(own.status).toBe(200);
    expect(await own.json()).toEqual(onView);
    expect(deps.isOwner).toHaveBeenLastCalledWith(owner);
  });

  it("refuses a bad change from someone who is not the owner as not theirs, before reading it", async () => {
    const { base, deps } = await serve();
    const response = await put(base, { on: "yes" }, asGuest);
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: EGRESS_OWNER_ONLY });
    expect(deps.save).not.toHaveBeenCalled();
  });

  it("says what it needs when the change is not valid", async () => {
    const { base, deps } = await serve();
    for (const body of [{ on: "yes" }, {}, { on: true, mac: "mac-1" }, null]) {
      const response = await put(base, body);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: EGRESS_HELP });
    }
    expect(deps.save).not.toHaveBeenCalled();
  });

  it("is not there outside a Cloud home, or for other methods and paths", async () => {
    const { base } = await serve({ cloudHome: false });
    expect(await (await fetch(`${base}/api/egress`)).json()).toEqual({ from: "inline routes" });
    expect(await (await put(base, { on: true })).json()).toEqual({ from: "inline routes" });
    const cloud = await serve();
    expect(await (await fetch(`${cloud.base}/api/egress`, { method: "DELETE" })).json()).toEqual({ from: "inline routes" });
    expect(await (await fetch(`${cloud.base}/api/egress/other`)).json()).toEqual({ from: "inline routes" });
  });

  it("offers the same live read of the setting that the settings module keeps", () => {
    expect(egressSetting).toBe(liveSetting);
  });
});
