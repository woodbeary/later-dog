import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { boxOwnerCall, createBoxOwnerRoutes } from "./box-owner.ts";
import { PASS } from "../routes/table.ts";

const scratch: string[] = [];
afterEach(() => {
  for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true });
  delete process.env.LATERDOG_COMPUTERS_API;
  delete process.env.LATERDOG_COMPUTERS_KEY_FILE;
});

it("passes on only the box actions the owner needs, and never deletes the box", () => {
  expect(boxOwnerCall("POST", "/api/laterdog/box")).toMatchObject({ method: "POST", path: "/box" });
  expect(boxOwnerCall("GET", "/api/laterdog/box/retirement")).toMatchObject({ path: "/box/retirement" });
  expect(boxOwnerCall("POST", "/api/laterdog/box/moves/dog-1/from/cmp_ab12")).toMatchObject({ path: "/box/moves/dog-1/from/cmp_ab12", timeoutMs: 20 * 60_000 });
  expect(boxOwnerCall("POST", "/api/laterdog/box/desktops/dog-1/run")).toMatchObject({ path: "/box/desktops/dog-1/run" });
  expect(boxOwnerCall("DELETE", "/api/laterdog/box")).toBeUndefined();
  expect(boxOwnerCall("POST", "/api/laterdog/box/moves/../from/cmp")).toBeUndefined();
  expect(boxOwnerCall("GET", "/api/laterdog/box-screens")).toBeUndefined();
});

function context(method: string, path: string, owner = true) {
  const answer: { status?: number; body?: unknown; headers: Record<string, string> } = { headers: {} };
  const res = { setHeader: (name: string, value: string) => { answer.headers[name] = value; } };
  const json = (_res: unknown, status: number, body: unknown) => { answer.status = status; answer.body = body; };
  return { answer, ctx: { req: {}, res, path, method, auth: { owner }, json, readBody: async () => ({ command: "ls", timeoutMs: 1000 }) } as never };
}

it("calls the computers service with the home's own key and returns its answer, for the owner only", async () => {
  const dir = mkdtempSync(join(tmpdir(), "laterdog-box-owner-"));
  scratch.push(dir);
  process.env.LATERDOG_COMPUTERS_API = "https://computers.example.test/v1";
  process.env.LATERDOG_COMPUTERS_KEY_FILE = join(dir, "key");
  writeFileSync(join(dir, "key"), "ldc_stand_in_key_for_tests_only_000000000000000");
  const seen: Array<{ url: string; method?: string; auth?: string; body?: unknown }> = [];
  const send = (async (url: string, init: RequestInit) => {
    seen.push({ url, method: init.method, auth: (init.headers as Record<string, string>).authorization, ...(init.body ? { body: JSON.parse(String(init.body)) } : {}) });
    return new Response(JSON.stringify({ box: { started: true, generation: 1 } }), { status: 202, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const routes = createBoxOwnerRoutes({ allowed: (auth) => (auth as unknown as { owner: boolean }).owner, send });
  const started = context("POST", "/api/laterdog/box");
  await routes(started.ctx);
  expect(started.answer).toMatchObject({ status: 202, body: { box: { started: true } } });
  expect(seen).toEqual([{ url: "https://computers.example.test/v1/box", method: "POST", auth: "Bearer ldc_stand_in_key_for_tests_only_000000000000000" }]);
  const stranger = context("POST", "/api/laterdog/box", false);
  await routes(stranger.ctx);
  expect(stranger.answer.status).toBe(403);
  const removal = context("DELETE", "/api/laterdog/box");
  await routes(removal.ctx);
  expect(removal.answer.status).toBe(404);
  expect(seen).toHaveLength(1);
  expect(await routes(context("GET", "/api/laterdog/box-screens").ctx)).toBe(PASS);
  await routes(context("POST", "/api/laterdog/box/desktops/dog-1/run").ctx);
  expect(seen[1]).toMatchObject({ url: "https://computers.example.test/v1/box/desktops/dog-1/run", method: "POST", body: { command: "ls", timeoutMs: 1000 } });
});
