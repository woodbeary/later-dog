import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

import { json, readBody } from "../harness/http.ts";
import { UsageResetError } from "../laterdog/usage-reset.ts";
import { requiredScope, type RequestAuth } from "../request-auth.ts";
import { dispatchRoutes } from "./table.ts";
import { createUsageResetRoutes, type UsageResetRouteDeps } from "./usage-reset.ts";

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
});

const ask = { instanceId: "codex", attemptId: "attempt-0001" };

async function serve(overrides: Partial<UsageResetRouteDeps> = {}) {
  const redeem = vi.fn(async () => "reset" as const);
  const deps: UsageResetRouteDeps = {
    redeemer: vi.fn((instanceId: string) => instanceId === "codex" ? redeem : undefined),
    reread: vi.fn(async () => undefined),
    ...overrides,
  };
  const routes = [createUsageResetRoutes(deps)];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const auth = { kind: "loopback", scopes: ["admin"] } as RequestAuth;
    const handled = await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody });
    if (!handled) json(res, 404, { from: "inline routes" });
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (body: unknown = ask, type = "application/json") => fetch(`${base}/api/plan-usage/reset`, {
    method: "POST", headers: { "content-type": type }, body: JSON.stringify(body),
  });
  return { deps, redeem, post };
}

describe("using a limit reset", () => {
  it("is for the owner only", () => {
    expect(requiredScope("POST", "/api/plan-usage/reset")).toBe("admin");
  });

  it("uses one reset for the attempt, then reads that account again", async () => {
    const { deps, redeem, post } = await serve();
    const response = await post();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ outcome: "reset" });
    expect(redeem).toHaveBeenCalledWith("attempt-0001");
    expect(deps.reread).toHaveBeenCalledWith("codex", "reset");
  });

  it("refuses a body it cannot trust", async () => {
    const { redeem, post } = await serve();
    for (const body of [{}, { instanceId: "codex" }, { instanceId: "codex", attemptId: "../x" }]) {
      expect((await post(body)).status).toBe(400);
    }
    expect((await post(ask, "text/plain")).status).toBe(415);
    expect(redeem).not.toHaveBeenCalled();
  });

  it("says when an account cannot use a reset here", async () => {
    const { post } = await serve();
    const response = await post({ instanceId: "claude", attemptId: "attempt-0001" });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "This account cannot use a reset from here." });
  });

  it("uses only one reset at a time for an account", async () => {
    let release = () => {};
    const gate = new Promise<void>((done) => { release = done; });
    const redeem = vi.fn(async () => { await gate; return "reset" as const; });
    const { post } = await serve({ redeemer: () => redeem });
    const first = post();
    await vi.waitFor(() => expect(redeem).toHaveBeenCalledTimes(1));
    const second = await post({ instanceId: "codex", attemptId: "attempt-0002" });
    expect(second.status).toBe(409);
    release();
    expect((await first).status).toBe(200);
    expect(redeem).toHaveBeenCalledTimes(1);
  });

  it("retries an unsettled attempt under the same id until Codex gives an answer", async () => {
    const redeem = vi.fn()
      .mockRejectedValueOnce(new UsageResetError("Codex did not answer. Check your usage before trying again."))
      .mockResolvedValueOnce("alreadyRedeemed")
      .mockResolvedValueOnce("reset");
    const { post } = await serve({ redeemer: () => redeem });
    expect((await post(ask)).status).toBe(502);
    expect((await post({ instanceId: "codex", attemptId: "attempt-0002" })).status).toBe(200);
    expect((await post({ instanceId: "codex", attemptId: "attempt-0003" })).status).toBe(200);
    expect(redeem.mock.calls.map(([attempt]) => attempt)).toEqual(["attempt-0001", "attempt-0001", "attempt-0003"]);
  });

  it("passes on why Codex could not use it", async () => {
    const redeem = vi.fn(async () => { throw new UsageResetError("Update Codex to use resets from later.dog."); });
    const { deps, post } = await serve({ redeemer: () => redeem });
    const response = await post();
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: "Update Codex to use resets from later.dog." });
    expect(deps.reread).not.toHaveBeenCalled();
  });
});
