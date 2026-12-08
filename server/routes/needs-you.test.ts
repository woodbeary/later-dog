import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import type { WireMessage } from "../../shared/wire.ts";
import { json, readBody } from "../harness/http.ts";
import { requiredScope } from "../request-auth.ts";
import { createNeedsYouDismissRoute, needKind, type NeedKind } from "./needs-you.ts";
import { dispatchRoutes } from "./table.ts";

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
});

const base: WireMessage = { id: "ask-1", at: 2, role: "bot", kind: "secret" };
const FORM: WireMessage = { ...base, secureForm: { title: "Sign in to the xAI console", host: "console.x.ai", status: "open", fields: [] } };
const KEY: WireMessage = { ...base, secret: { label: "OpenAI key" } as WireMessage["secret"] };
const DEVICE: WireMessage = { ...base, kind: "options", card: { deviceApproval: { service: "GitHub", status: "waiting" } } as WireMessage["card"] };
const TAKEOVER: WireMessage = { ...base, kind: "options", card: { takeoverRequest: { step: "Approve the passkey", status: "in-control" } } as WireMessage["card"] };

async function serve(message: WireMessage | undefined, closes = true) {
  const calls: Array<[NeedKind, string, string, string]> = [];
  const dismiss = (kind: NeedKind) => (botId: string, threadId: string, found: WireMessage) => { calls.push([kind, botId, threadId, found.id]); return closes; };
  const routes = [createNeedsYouDismissRoute({
    message: (botId, threadId, messageId) => (botId === "interpreter" && threadId === "thread-1" && messageId === message?.id ? message : undefined),
    dismiss: { "secure-form": dismiss("secure-form"), secret: dismiss("secret"), "device-approval": dismiss("device-approval"), takeover: dismiss("takeover") },
  })];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const handled = await dispatchRoutes(routes, {
      req, res, url, path: url.pathname, method: req.method ?? "GET",
      auth: { kind: "loopback", scopes: ["admin"] }, json, readBody,
    });
    if (!handled) json(res, 404, { from: "inline routes" });
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const at = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = async (path: string, body: unknown) => {
    const response = await fetch(at + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  return { post, calls };
}

describe("Not now on a forwarded Needs you", () => {
  it("is admin-scoped like the cards it closes", () => {
    expect(requiredScope("POST", "/api/bots/interpreter/needs-you/ask-1/dismiss")).toBe("admin");
  });

  it("knows each kind of card that can need the person", () => {
    expect([FORM, KEY, DEVICE, TAKEOVER].map(needKind)).toEqual(["secure-form", "secret", "device-approval", "takeover"]);
    expect(needKind({ ...base, kind: "text" })).toBeUndefined();
  });

  it.each([
    ["a Secure Form", FORM, "secure-form"],
    ["a key request", KEY, "secret"],
    ["a device sign-in", DEVICE, "device-approval"],
    ["a computer hand-over", TAKEOVER, "takeover"],
  ] as const)("closes %s through its own card's way of closing", async (_label, message, kind) => {
    const { post, calls } = await serve(message);
    expect(await post("/api/bots/interpreter/needs-you/ask-1/dismiss", { threadId: "thread-1" })).toEqual({ status: 200, body: { dismissed: true } });
    expect(calls).toEqual([[kind, "interpreter", "thread-1", "ask-1"]]);
  });

  it("closes a card in a group chat as the dog that asked", async () => {
    const { post, calls } = await serve({ ...FORM, from: { botId: "kennel", name: "Kennel", color: "yellow" } });
    expect(await post("/api/bots/interpreter/needs-you/ask-1/dismiss", { threadId: "thread-1" })).toEqual({ status: 200, body: { dismissed: true } });
    expect(calls).toEqual([["secure-form", "kennel", "thread-1", "ask-1"]]);
  });

  it("answers at once for a card that is no longer waiting, and closes nothing", async () => {
    const { post, calls } = await serve({ ...FORM, secureForm: { ...FORM.secureForm!, status: "filled" } });
    expect(await post("/api/bots/interpreter/needs-you/ask-1/dismiss", { threadId: "thread-1" })).toEqual({ status: 200, body: { dismissed: true } });
    expect(calls).toEqual([]);
  });

  it("says so when the card can't be closed right now", async () => {
    const { post } = await serve({ ...FORM, secureForm: { ...FORM.secureForm!, status: "sending" } }, false);
    expect(await post("/api/bots/interpreter/needs-you/ask-1/dismiss", { threadId: "thread-1" })).toEqual({ status: 409, body: { error: "This can't be closed right now. Open it to answer it." } });
  });

  it("finds nothing outside the dog's own chat, or without a chat", async () => {
    const { post, calls } = await serve(FORM);
    expect((await post("/api/bots/heloc/needs-you/ask-1/dismiss", { threadId: "thread-1" })).status).toBe(404);
    expect((await post("/api/bots/interpreter/needs-you/ask-1/dismiss", {})).status).toBe(404);
    expect((await post("/api/bots/interpreter/needs-you/other/dismiss", { threadId: "thread-1" })).status).toBe(404);
    expect(calls).toEqual([]);
  });
});
