import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

import { json, readBody } from "../harness/http.ts";
import type { RequestAuth } from "../request-auth.ts";
import { createComputerCopiesRoutes, type ComputerCopiesRouteDeps } from "./computer-copies.ts";
import { dispatchRoutes } from "./table.ts";

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
});

const DAY = { kind: "day", name: "2026-12-17" };

async function serve(overrides: Partial<ComputerCopiesRouteDeps> = {}) {
  const deps: ComputerCopiesRouteDeps = {
    bot: vi.fn((id: string) => (id === "rex" ? { id: "rex" } : undefined)),
    list: vi.fn(async () => ({ status: 200, body: { copies: [DAY], going: null, last: null } })),
    goBack: vi.fn(() => ({ status: 202, body: { going: { copy: DAY, startedAt: 1 } } })),
    ...overrides,
  };
  const routes = [createComputerCopiesRoutes(deps)];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const auth = { kind: "loopback", scopes: ["admin"] } as RequestAuth;
    try {
      const handled = await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody });
      if (!handled) json(res, 404, { from: "inline routes" });
    } catch (error) {
      json(res, (error as { status?: number }).status ?? 500, { error: error instanceof Error ? error.message : String(error) });
    }
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, deps };
}

const post = (base: string, path: string, body: unknown, type = "application/json") => fetch(`${base}${path}`, { method: "POST", headers: { "content-type": type }, body: JSON.stringify(body) });

describe("a dog's saved copies over the app's own routes", () => {
  it("lists a dog's copies", async () => {
    const { base, deps } = await serve();
    const response = await fetch(`${base}/api/bots/rex/computer/copies`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ copies: [DAY], going: null, last: null });
    expect(deps.list).toHaveBeenCalledWith("rex");
  });

  it("starts a return with the copy the person chose and answers at once", async () => {
    const { base, deps } = await serve();
    const response = await post(base, "/api/bots/rex/computer/go-back", { copy: DAY });
    expect(response.status).toBe(202);
    expect(await response.json()).toEqual({ going: { copy: DAY, startedAt: 1 } });
    expect(deps.goBack).toHaveBeenCalledWith("rex", { copy: DAY });
  });

  it("passes on the refusal the copies service gives", async () => {
    const { base } = await serve({ goBack: vi.fn(() => ({ status: 409, body: { error: "The dog is working.", code: "working" } })) });
    const response = await post(base, "/api/bots/rex/computer/go-back", { copy: DAY });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "The dog is working.", code: "working" });
  });

  it("answers only its own paths and methods, for a dog that exists, with a JSON body", async () => {
    const { base, deps } = await serve();
    expect((await fetch(`${base}/api/bots/ghost/computer/copies`)).status).toBe(404);
    expect(await (await fetch(`${base}/api/bots/rex/computer/go-back`)).json()).toEqual({ from: "inline routes" });
    expect(await (await post(base, "/api/bots/rex/computer/copies", {})).json()).toEqual({ from: "inline routes" });
    expect(await (await fetch(`${base}/api/bots/rex/computer/control`)).json()).toEqual({ from: "inline routes" });
    expect((await post(base, "/api/bots/rex/computer/go-back", { copy: DAY }, "text/plain")).status).toBe(415);
    expect(deps.goBack).not.toHaveBeenCalled();
    expect(deps.list).not.toHaveBeenCalled();
  });
});
