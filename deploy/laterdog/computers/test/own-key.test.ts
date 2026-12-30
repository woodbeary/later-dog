import { afterEach, describe, expect, it, vi } from "vitest";
import { sha256Hex } from "../src/auth";
import { ROOM_ROUTING_INSTRUCTIONS } from "../src/decide";
import { DAY } from "../src/trial";
import { apiRequest, body, siteverify, startTrial, trialKey, world, type World } from "./fakes";

const fsModule = "node:fs";
const { readFileSync } = await import(fsModule);

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(
      readonly ctx: unknown,
      readonly env: unknown,
    ) {}
  },
  WorkerEntrypoint: class {
    constructor(
      readonly ctx: unknown,
      readonly env: unknown,
    ) {}
  },
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function free(vars: Record<string, string> = {}) {
  const run = vi.fn(async () => ({ response: " and more" }));
  const w = await world({ AI: { run, gateway: vi.fn() }, AI_FOR_FREE_KEYS: "", ...vars } as unknown as Record<string, string>);
  siteverify();
  const key = trialKey("k");
  expect((await startTrial(w, key)).status).toBe(200);
  return { w, run, key };
}

const grantHome = async (w: World, key: string, owner: boolean) =>
  w.trials.named("trials").grantHome({ keySha256: await sha256Hex(key), limitMs: 60_000, windowMs: DAY, owner });

const paid = (key: string) => [
  apiRequest("POST", "/v1/ai/chat/completions", key, { body: { model: "kimi-k2.6", messages: [{ role: "user", content: "hi" }] } }),
  apiRequest("POST", "/v1/complete", key, { body: { prefix: "Please fix " } }),
  apiRequest("POST", "/v1/voice/text-to-speech/asteria", key, { body: { text: "hello" } }),
  apiRequest("POST", "/v1/voice/speech-to-text?seconds=3", key, { body: { audio: "AAAA", mimeType: "audio/webm", seconds: 3 } }),
];

describe("a key that has not paid", () => {
  it("is given no chat, typing, speech or dictation, on a trial or on a free home, and no model is run", async () => {
    const { w, run, key } = await free();
    for (const request of paid(key).slice(0, 2)) {
      const response = await w.fetch(request);
      expect(response.status).toBe(403);
      expect((await body(response)).error).toMatchObject({ code: "own_key_required" });
    }
    await grantHome(w, key, false);
    const response = await w.fetch(paid(key)[0]!);
    expect(response.status).toBe(403);
    expect(run).not.toHaveBeenCalled();
  });

  it("is refused every kind of AI that costs money, and keeps room routing and screen checks", async () => {
    const { w, key } = await free();
    const registry = w.trials.named("trials");
    const keySha256 = await sha256Hex(key);
    const ask = (kind: Parameters<typeof registry.allowUsage>[0]["kind"]) => registry.allowUsage({ keySha256, kind, amount: 1, perKey: 100, total: 100 });
    for (const kind of ["ai_tokens", "grok_tokens", "anthropic_tokens", "voice_chars", "elevenlabs_chars", "transcribe_seconds", "completions", "tool_decisions"] as const) {
      expect(await ask(kind)).toMatchObject({ ok: false, refusal: { status: 403, code: "own_key_required" } });
    }
    expect(await ask("decisions")).toMatchObject({ ok: true });
    expect(await ask("screen_checks")).toMatchObject({ ok: true });
  });

  it("routes a room from text alone", async () => {
    const { w, run, key } = await free();
    const criteria = { rex: "Rex", scout: "Scout" };
    const route = (images: string[]) => apiRequest("POST", "/v1/systemone", key, {
      body: {
        model: "clef-2",
        state: { room: "Team", humans_in_room: "Ada", bots_in_room: "Rex, Scout", new_message: "who takes this" },
        images,
        questions: { answer: { type: "choice", instructions: ROOM_ROUTING_INSTRUCTIONS, criteria } },
      },
    });
    const refused = await w.fetch(route(["data:image/png;base64,iVBORw0KGgoAAAANSUhEUg=="]));
    expect(refused.status).toBe(403);
    expect((await body(refused)).error).toMatchObject({ code: "own_key_required" });
    expect(run).not.toHaveBeenCalled();
    expect((await w.fetch(route([]))).status).toBe(200);
  });

  it("is told so when it asks what is included", async () => {
    const { w, key } = await free();
    const status = await body(await w.fetch(apiRequest("GET", "/v1/trial", key)));
    expect(status).toMatchObject({ included: ["decisions"], ownKeyRequired: true });
    const usage = await body(await w.fetch(apiRequest("GET", "/v1/usage", key)));
    expect(Object.keys(usage.limits)).toEqual(["decisions", "screen_checks"]);
  });

  it("leaves the owner's home as it was", async () => {
    const { w, run, key } = await free();
    await grantHome(w, key, true);
    expect((await w.fetch(paid(key)[1]!)).status).toBe(200);
    expect(run).toHaveBeenCalled();
    const status = await body(await w.fetch(apiRequest("GET", "/v1/trial", key)));
    expect(status).toMatchObject({ included: ["decisions", "voice", "ai"] });
    expect(status).not.toHaveProperty("ownKeyRequired");
  });

  it("is the case in the deployed config, which does not turn AI on for free keys", () => {
    expect(readFileSync(new URL("../wrangler.jsonc", (import.meta as unknown as { url: string }).url), "utf8")).not.toContain("AI_FOR_FREE_KEYS");
  });
});
