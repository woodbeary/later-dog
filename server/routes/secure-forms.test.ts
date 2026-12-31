import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import { json, readBody } from "../harness/http.ts";
import type { SecureFormSubmit } from "../laterdog/secure-form.ts";
import type { SecureFormCardData } from "../../shared/secure-form.ts";
import { requiredScope } from "../request-auth.ts";
import { createSecureFormRoutes, SECURE_FORM_BODY_BYTES } from "./secure-forms.ts";
import { dispatchRoutes } from "./table.ts";

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
});

async function serve(answer: SecureFormSubmit) {
  const calls: unknown[][] = [];
  const routes = [createSecureFormRoutes({ forms: {
    submit: (...args) => { calls.push(["submit", ...args]); return answer; },
    useSaved: (...args) => { calls.push(["useSaved", ...args]); return answer; },
    dismiss: (...args) => { calls.push(["dismiss", ...args]); return answer; },
  } })];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    try {
      const handled = await dispatchRoutes(routes, {
        req, res, url, path: url.pathname, method: req.method ?? "GET",
        auth: { kind: "loopback", scopes: ["admin"] }, json, readBody,
      });
      if (!handled) json(res, 404, { from: "inline routes" });
    } catch (error) {
      json(res, (error as { status?: number }).status ?? 500, { error: error instanceof Error ? error.message : String(error) });
    }
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, calls };
}

const submit = (base: string, body: unknown, method = "POST") => fetch(`${base}/api/bots/dog-1/secure-forms/form-1/submit`, {
  method, headers: { "content-type": "application/json" }, ...(method === "POST" ? { body: JSON.stringify(body) } : {}),
});

const CARD: SecureFormCardData = { title: "Sign in to Example", host: "example.com", fields: [], status: "sending", until: 1 };
const SENDING: SecureFormSubmit = { ok: true, card: CARD };

describe("Secure Form submit route", () => {
  it("is admin-scoped", () => {
    expect(requiredScope("POST", "/api/bots/dog-1/secure-forms/form-1/submit")).toBe("admin");
  });

  it("hands the values to the form it names and answers with the sealed card", async () => {
    const { base, calls } = await serve(SENDING);
    const response = await submit(base, { threadId: "thread-1", values: { email: "kit@example.com" } });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ card: CARD });
    expect(calls).toEqual([["submit", "dog-1", "thread-1", "form-1", { email: "kit@example.com" }, { save: false }]]);
  });

  it("asks the form to save the login only when the person ticked it", async () => {
    const { base, calls } = await serve({ ok: true, card: CARD, saved: true });
    const response = await submit(base, { threadId: "thread-1", values: { email: "kit@example.com" }, save: true });
    expect(await response.json()).toEqual({ card: CARD, saved: true });
    expect(calls).toEqual([["submit", "dog-1", "thread-1", "form-1", { email: "kit@example.com" }, { save: true }]]);
  });

  it("forwards an explicit boolean saveChoice and ignores non-boolean values", async () => {
    const { base, calls } = await serve(SENDING);
    await submit(base, { threadId: "thread-1", values: { email: "kit@example.com" }, saveChoice: false });
    await submit(base, { threadId: "thread-1", values: { email: "kit@example.com" }, save: true, saveChoice: true });
    await submit(base, { threadId: "thread-1", values: { email: "kit@example.com" }, saveChoice: "false" });
    expect(calls).toEqual([
      ["submit", "dog-1", "thread-1", "form-1", { email: "kit@example.com" }, { save: false, saveChoice: false }],
      ["submit", "dog-1", "thread-1", "form-1", { email: "kit@example.com" }, { save: true, saveChoice: true }],
      ["submit", "dog-1", "thread-1", "form-1", { email: "kit@example.com" }, { save: false }],
    ]);
  });

  it("fills the form from a saved login when the body names one, and never reads values then", async () => {
    const { base, calls } = await serve(SENDING);
    const response = await submit(base, { threadId: "thread-1", login: "login-1", always: true, values: { email: "ignored" } });
    expect(response.status).toBe(200);
    expect(calls).toEqual([["useSaved", "dog-1", "thread-1", "form-1", { login: "login-1", always: true }]]);
  });

  it("passes on the form's refusal with its status", async () => {
    const { base } = await serve({ ok: false, status: 409, error: "This form was already sent." });
    const response = await submit(base, { threadId: "thread-1", values: {} });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "This form was already sent." });
  });

  it("refuses a body over the Secure Form limit before the form sees it", async () => {
    const { base, calls } = await serve(SENDING);
    const response = await submit(base, { threadId: "thread-1", values: { note: "x".repeat(SECURE_FORM_BODY_BYTES) } });
    expect(response.status).toBe(413);
    expect(calls).toEqual([]);
  });

  it("closes the form it names on Not now, without reading anything else in the body", async () => {
    const closed: SecureFormCardData = { ...CARD, status: "dismissed", until: undefined };
    const { base, calls } = await serve({ ok: true, card: closed });
    expect(requiredScope("POST", "/api/bots/dog-1/secure-forms/form-1/dismiss")).toBe("admin");
    const response = await fetch(`${base}/api/bots/dog-1/secure-forms/form-1/dismiss`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ threadId: "thread-1", values: { email: "ignored" } }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ card: closed });
    expect(calls).toEqual([["dismiss", "dog-1", "thread-1", "form-1"]]);
  });

  it("leaves other methods to the inline routes", async () => {
    const { base, calls } = await serve(SENDING);
    const response = await submit(base, undefined, "GET");
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ from: "inline routes" });
    expect(calls).toEqual([]);
  });
});
