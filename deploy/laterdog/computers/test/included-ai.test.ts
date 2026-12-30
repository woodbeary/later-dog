import { afterEach, describe, expect, it, vi } from "vitest";
import { sha256Hex } from "../src/auth";
import { AI_BUSY, AI_DEFAULT_MODEL, AI_WORKERS_MODEL, WORKERS_CHOICES, WORKERS_MAX_OUTPUT_TOKENS, catalogStatus, catalogStatuses, chatRequest, grokTools, openAiStream, plainErrors, portablePattern, streamedTokens, streamedUsage, tokensOf, usableStream, usageOf } from "../src/ai";
import { COMPLETE_DEFAULT_MODEL } from "../src/complete";
import { DECIDE_MODELS } from "../src/decide";
import { TRANSCRIBE_MODEL } from "../src/transcribe";
import { DAY } from "../src/trial";
import { VOICE_MODEL } from "../src/voice";
import { ORIGIN, apiRequest, body, siteverify, startTrial, trialKey, world, viaGateway, viaWorkersChat } from "./fakes";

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

const sse = (chunks: unknown[]) => new ReadableStream<Uint8Array>({
  start(controller) {
    const encoder = new TextEncoder();
    for (const chunk of chunks) controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
    controller.enqueue(encoder.encode("data: [DONE]\n\n"));
    controller.close();
  },
});

const workersSse = (lines: unknown[]) => new ReadableStream<Uint8Array>({
  start(controller) {
    const encoder = new TextEncoder();
    for (const line of lines) controller.enqueue(encoder.encode(`data: ${JSON.stringify(line)}\n\n`));
    controller.enqueue(encoder.encode("data: [DONE]\n\n"));
    controller.close();
  },
});

const KIMI_STREAM = [
  { id: "c1", object: "chat.completion.chunk", created: 1, model: AI_WORKERS_MODEL, choices: [{ index: 0, delta: { role: "assistant", content: "" } }], usage: { prompt_tokens: 900, completion_tokens: 0, total_tokens: 900 }, p: "pad" },
  { id: "c1", object: "chat.completion.chunk", created: 1, model: AI_WORKERS_MODEL, choices: [{ index: 0, delta: { content: "Hi" } }], usage: { prompt_tokens: 0, completion_tokens: 1, total_tokens: 1 }, p: "pad" },
  { id: "c1", object: "chat.completion.chunk", created: 1, model: AI_WORKERS_MODEL, choices: [], usage: { prompt_tokens: 0, completion_tokens: 1, total_tokens: 1 }, p: "pad" },
  { response: "", usage: { prompt_tokens: 900, completion_tokens: 100, total_tokens: 1000 } },
];

const GROK_FIRST = { XAI_API_KEY: "xai-test", TRIAL_AI_FIRST: "xai" };
const XAI_ERROR = { error: { message: "The model is currently at capacity. Use a higher service tier: https://docs.example/priority", type: "server_error" } };

const RETIRED = `5028: ${AI_WORKERS_MODEL} was deprecated on 2026-11-20. See the model catalog for alternatives`;
const SCHEMA_REFUSAL = "{\"code\":\"Client specified an invalid argument\",\"error\":\"Schema validation failed: /properties/model/pattern is not a \\\"regex\\\"\"}";

async function ai(vars: Record<string, string> = GROK_FIRST, grok: "ok" | "down" | "busy" | "refuses" = "ok", workers: "ok" | "down" | "retired" = "ok", catalog: string[] = [AI_WORKERS_MODEL]) {
  const gatewayRun = vi.fn(async (request: { query: { stream?: boolean } }) => grok === "down"
    ? new Response("{\"error\":\"Model not found\"}", { status: 404 })
    : grok === "refuses"
    ? new Response(SCHEMA_REFUSAL, { status: 400 })
    : grok === "busy"
      ? request.query.stream ? new Response(sse([XAI_ERROR]), { headers: { "content-type": "text/event-stream" } }) : Response.json(XAI_ERROR)
      : request.query.stream
      ? new Response(sse([{ choices: [{ delta: { content: "Hi" } }] }, { choices: [], usage: { prompt_tokens: 900, completion_tokens: 100, total_tokens: 1000 } }]), { headers: { "content-type": "text/event-stream" } })
      : Response.json({ choices: [{ message: { role: "assistant", content: "Hi" } }], usage: { prompt_tokens: 40, completion_tokens: 2, total_tokens: 42 } }));
  const gateway = vi.fn(() => ({ run: gatewayRun }));
  const run = vi.fn(async (_model: string, input: { stream?: boolean }) => workers === "down"
    ? Promise.reject(new Error("3040: Capacity temporarily exceeded"))
    : workers === "retired"
    ? Promise.reject(new Error(RETIRED))
    : input.stream
    ? workersSse(KIMI_STREAM)
    : { id: "c2", object: "chat.completion", model: AI_WORKERS_MODEL, choices: [{ index: 0, message: { role: "assistant", content: "Hi" } }], usage: { prompt_tokens: 40, completion_tokens: 2, total_tokens: 42 } });
  const models = vi.fn(async ({ page = 1 }: { page?: number } = {}) => page === 1 ? catalog.map((name) => ({ name, properties: [] })) : []);
  const w = await world({ AI: { run, gateway, models }, ...vars } as unknown as Record<string, string>);
  siteverify();
  const key = trialKey("k");
  expect((await startTrial(w, key)).status).toBe(200);
  const keySha256 = await sha256Hex(key);
  const registry = w.trials.instances.get("trials") as unknown as { ctx: DurableObjectState };
  const used = async () => (registry.ctx.storage.sql.exec<{ used: number }>("SELECT used FROM usage WHERE key_sha256 = ? AND kind = 'ai_tokens'", keySha256).toArray()[0]?.used ?? 0) < 1_041;
  return { w, key, gateway, gatewayRun, run, used };
}

const frames = (text: string) => text.split("\n").filter((line) => line.startsWith("data: ")).map((line) => line.slice(6)).filter((data) => data !== "[DONE]").map((data) => JSON.parse(data) as Record<string, unknown>);

const chat = (stream: boolean, extra: Record<string, unknown> = {}) => ({ model: "later-dog", stream, messages: [{ role: "user", content: "hello" }], ...extra });

describe("the included AI", () => {
  it("lends only expiring chat access to a computer and meters its original account", async () => {
    const { w, key, gatewayRun } = await ai();
    const grant = await w.fetch(apiRequest("POST", "/v1/ai/grant", key));
    expect(grant.status).toBe(200);
    const { token } = await grant.json() as { token: string };
    expect(token).not.toContain(key);
    const ask = (credential: string) => w.fetch(apiRequest("POST", "/v1/ai/chat/completions", credential, { body: chat(false) }));
    expect((await ask(token)).status).toBe(200);
    expect(gatewayRun.mock.calls[0]![0]).toMatchObject({ headers: { "cf-aig-metadata": JSON.stringify((await viaGateway(key)).gateway.metadata) } });
    expect((await w.fetch(apiRequest("POST", "/v1/ai/grant", token))).status).toBe(401);
    expect((await w.fetch(apiRequest("GET", "/v1/usage", token))).status).toBe(401);
    expect((await ask(token.replace(/\d+(?=\.[A-Za-z0-9_-]+$)/, "1"))).status).toBe(401);
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 3_601_000);
    expect((await ask(token)).status).toBe(401);
  });

  it("answers a trial's chat with Grok through the AI Gateway on the included model, and counts its tokens", async () => {
    const { w, key, gateway, gatewayRun, used } = await ai();
    const response = await w.fetch(apiRequest("POST", "/v1/ai/chat/completions", key, { body: chat(false, { api_key: "x", n: 5, max_tokens: 900_000 }) }));
    expect(response.status).toBe(200);
    expect((await body(response)).choices[0].message.content).toBe("Hi");
    expect(gateway).toHaveBeenCalledWith("default");
    const sent = gatewayRun.mock.calls[0]![0] as { provider: string; endpoint: string; headers: Record<string, unknown>; query: Record<string, unknown> };
    expect(sent).toMatchObject({ provider: "grok", endpoint: "v1/chat/completions", headers: { Authorization: "Bearer xai-test", "cf-aig-collect-log": false, "cf-aig-metadata": JSON.stringify((await viaGateway(key)).gateway.metadata) } });
    expect(sent.query).toEqual({ model: AI_DEFAULT_MODEL, stream: false, messages: chat(false).messages, max_tokens: 32_000 });
    expect(await used()).toBe(true);
  });

  it("sends the app's standing model to Grok first and a model the person picked to Workers AI first", async () => {
    const { w, key, gatewayRun, run } = await ai();
    const standing = await w.fetch(apiRequest("POST", "/v1/ai/chat/completions", key, { body: chat(false, { model: "kimi-k2.6" }) }));
    expect(standing.headers.get("x-ai-engine")).toBe("grok");
    expect((gatewayRun.mock.calls[0]![0] as { query: { model: string } }).query.model).toBe(AI_DEFAULT_MODEL);
    expect(run).not.toHaveBeenCalled();
    const picked = await w.fetch(apiRequest("POST", "/v1/ai/chat/completions", key, { body: chat(false, { model: "gpt-oss-120b" }) }));
    expect(picked.headers.get("x-ai-engine")).toBe("workers");
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("answers an app still asking for the removed GLM 5.3 as it answers the standing model", async () => {
    const old = { model: "glm-5.3", reasoning_effort: "max" };
    const grok = await ai();
    const first = await grok.w.fetch(apiRequest("POST", "/v1/ai/chat/completions", grok.key, { body: chat(false, old) }));
    expect(first.status).toBe(200);
    expect(first.headers.get("x-ai-engine")).toBe("grok");
    expect(grok.run).not.toHaveBeenCalled();
    const workersOnly = await ai({});
    const second = await workersOnly.w.fetch(apiRequest("POST", "/v1/ai/chat/completions", workersOnly.key, { body: chat(false, old) }));
    expect(second.status).toBe(200);
    expect((workersOnly.run.mock.calls[0] as unknown[])[0]).toBe(AI_WORKERS_MODEL);
    expect((workersOnly.run.mock.calls[0] as unknown[])[1]).toMatchObject({ chat_template_kwargs: { thinking: false } });
    expect((workersOnly.run.mock.calls[0] as unknown[])[1]).not.toHaveProperty("reasoning_effort");
  });

  it("streams the answer back and charges the tokens the stream reports", async () => {
    const { w, key, gatewayRun, used } = await ai();
    const response = await w.fetch(apiRequest("POST", "/v1/ai/chat/completions", key, { body: chat(true) }));
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    expect(await response.text()).toContain('"content":"Hi"');
    await Promise.all(w.background);
    expect((gatewayRun.mock.calls[0]![0] as { query: Record<string, unknown> }).query).toMatchObject({ stream: true, stream_options: { include_usage: true } });
    expect(await used()).toBe(true);
    await w.fetch(apiRequest("POST", "/v1/ai/chat/completions", key, { body: chat(false) }));
    expect(await used()).toBe(false);
  });

  it("refuses strangers, browsers, empty chats and ended trials, and says so when it isn't set up", async () => {
    const { w, key, gatewayRun } = await ai();
    expect((await w.fetch(apiRequest("POST", "/v1/ai/chat/completions", trialKey("z"), { body: chat(false) }))).status).toBe(401);
    expect((await w.fetch(apiRequest("POST", "/v1/ai/chat/completions", key, { body: chat(false), headers: { origin: ORIGIN } }))).status).toBe(403);
    expect((await w.fetch(apiRequest("POST", "/v1/ai/chat/completions", key, { body: { messages: [] } }))).status).toBe(400);
    await w.advance(8 * DAY);
    expect((await w.fetch(apiRequest("POST", "/v1/ai/chat/completions", key, { body: chat(false) }))).status).toBe(401);
    expect(gatewayRun).not.toHaveBeenCalled();
    const bare = await world();
    siteverify();
    const bareKey = trialKey("b");
    expect((await startTrial(bare, bareKey)).status).toBe(200);
    expect((await bare.fetch(apiRequest("POST", "/v1/ai/chat/completions", bareKey, { body: chat(false) }))).status).toBe(503);
  });

  it("answers on Workers AI without an xAI key, with thinking off and only the fields it allows", async () => {
    const { w, key, gatewayRun, run, used } = await ai({});
    const response = await w.fetch(apiRequest("POST", "/v1/ai/chat/completions", key, { body: chat(false, { api_key: "x", tools: [{ type: "function", function: { name: "f" } }] }) }));
    expect(response.status).toBe(200);
    expect((await body(response)).choices[0].message.content).toBe("Hi");
    expect(gatewayRun).not.toHaveBeenCalled();
    expect(run).toHaveBeenCalledWith(AI_WORKERS_MODEL, { stream: false, messages: chat(false).messages, tools: [{ type: "function", function: { name: "f" } }], max_tokens: WORKERS_MAX_OUTPUT_TOKENS, chat_template_kwargs: { thinking: false } }, await viaWorkersChat(key));
    expect(await used()).toBe(true);
  });

  it.each([
    ["kimi-k2.6", undefined, { chat_template_kwargs: { thinking: false } }],
    ["kimi-k2.6", "none", { chat_template_kwargs: { thinking: false } }],
    ["kimi-k2.6", "high", { reasoning_effort: "high" }],
    ["kimi-k2.6", "medium", { chat_template_kwargs: { thinking: false } }],
    ["gpt-oss-120b", "high", { reasoning_effort: "high" }],
    ["qwen3.8-27b", undefined, {}],
    ["qwen3.8-27b", "none", { chat_template_kwargs: { enable_thinking: false } }],
    ["qwen3.8-27b", "xhigh", { reasoning_effort: "xhigh" }],
  ] as const)("asks %s for the thinking a person chose (%s) in the words that model takes", async (model, effort, thinking) => {
    const { w, key, run } = await ai({});
    const response = await w.fetch(apiRequest("POST", "/v1/ai/chat/completions", key, { body: chat(false, { model, ...(effort ? { reasoning_effort: effort } : {}) }) }));
    expect(response.status).toBe(200);
    const sent = run.mock.calls[0]![1] as Record<string, unknown>;
    const { messages: _messages, max_tokens: _max, stream: _stream, ...extra } = sent;
    expect(extra).toEqual(thinking);
  });

  it("gives GPT-OSS an empty text for a tool step that said nothing, since it refuses a missing one", async () => {
    const { w, key, run } = await ai({});
    const messages = [
      { role: "user", content: "Read it." },
      { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "f", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "c1", content: "done" },
    ];
    for (const model of ["gpt-oss-120b", "qwen3.8-27b"]) expect((await w.fetch(apiRequest("POST", "/v1/ai/chat/completions", key, { body: chat(false, { model, messages }) }))).status).toBe(200);
    const sent = run.mock.calls.map((call) => (call[1] as { messages: Array<{ content: unknown }> }).messages[1]!.content);
    expect(sent).toEqual(["", null]);
  });

  it("never sends the chosen thinking to Grok when it stands in for a free model", async () => {
    const { w, key, gatewayRun } = await ai({ XAI_API_KEY: "xai-test" }, "ok", "down");
    const response = await w.fetch(apiRequest("POST", "/v1/ai/chat/completions", key, { body: chat(false, { model: "kimi-k2.6", reasoning_effort: "max" }) }));
    expect(response.status).toBe(200);
    expect(gatewayRun.mock.calls[0]![0].query).not.toHaveProperty("reasoning_effort");
  });

  it("turns the Workers AI stream into plain OpenAI chunks with one final usage, and charges it", async () => {
    const { w, key, used } = await ai({});
    const response = await w.fetch(apiRequest("POST", "/v1/ai/chat/completions", key, { body: chat(true) }));
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    const text = await response.text();
    expect(text.trimEnd().endsWith("data: [DONE]")).toBe(true);
    const sent = frames(text);
    expect(sent.map((frame) => ("usage" in frame) || ("p" in frame))).toEqual([false, false, true]);
    expect(sent[1]).toMatchObject({ choices: [{ delta: { content: "Hi" } }] });
    expect(sent[2]).toEqual({ id: "c1", created: 1, model: AI_WORKERS_MODEL, object: "chat.completion.chunk", choices: [], usage: { prompt_tokens: 900, completion_tokens: 100, total_tokens: 1000 } });
    await Promise.all(w.background);
    expect(await used()).toBe(true);
    await w.fetch(apiRequest("POST", "/v1/ai/chat/completions", key, { body: chat(false) }));
    expect(await used()).toBe(false);
  });

  it("falls back to Workers AI when xAI does not answer", async () => {
    const { w, key, gatewayRun, run } = await ai(GROK_FIRST, "down");
    const response = await w.fetch(apiRequest("POST", "/v1/ai/chat/completions", key, { body: chat(false) }));
    expect(response.status).toBe(200);
    expect(gatewayRun).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("asks Workers AI first when both are set up, and xAI only when Workers AI fails", async () => {
    const both = await ai({ XAI_API_KEY: "xai-test" });
    expect((await both.w.fetch(apiRequest("POST", "/v1/ai/chat/completions", both.key, { body: chat(false) }))).status).toBe(200);
    expect(both.run).toHaveBeenCalledTimes(1);
    expect(both.gatewayRun).not.toHaveBeenCalled();
    const down = await ai({ XAI_API_KEY: "xai-test" }, "ok", "down");
    const response = await down.w.fetch(apiRequest("POST", "/v1/ai/chat/completions", down.key, { body: chat(false) }));
    expect(response.status).toBe(200);
    expect(down.gatewayRun).toHaveBeenCalledTimes(1);
    const none = await ai({}, "ok", "down");
    const failed = await none.w.fetch(apiRequest("POST", "/v1/ai/chat/completions", none.key, { body: chat(true) }));
    expect(failed.status).toBe(503);
    expect((await body(failed)).error).toEqual({ code: "busy", message: `The included models are busy: ${AI_WORKERS_MODEL} on Workers AI is at capacity (3040).` });
    expect(await none.used()).toBe(true);
  });

  it("asks xAI first when a home key picked a Grok model", async () => {
    const { w, key, gatewayRun, run } = await ai({ XAI_API_KEY: "xai-test" });
    await w.trials.named("trials").grantHome({ keySha256: await sha256Hex(key), limitMs: 60_000, windowMs: DAY, owner: false });
    expect((await w.fetch(apiRequest("POST", "/v1/ai/chat/completions", key, { body: chat(false, { model: "grok-4.3" }) }))).status).toBe(200);
    expect(gatewayRun).toHaveBeenCalledTimes(1);
    expect(run).not.toHaveBeenCalled();
  });

  it("answers a free trial's Grok pick with Workers AI, keeping Grok as the fallback only", async () => {
    const { w, key, gatewayRun, run } = await ai({ XAI_API_KEY: "xai-test" });
    expect((await w.fetch(apiRequest("POST", "/v1/ai/chat/completions", key, { body: chat(false, { model: "grok-4.3" }) }))).status).toBe(200);
    expect(run).toHaveBeenCalledTimes(1);
    expect(gatewayRun).not.toHaveBeenCalled();
    const down = await ai({ XAI_API_KEY: "xai-test" }, "ok", "down");
    expect((await down.w.fetch(apiRequest("POST", "/v1/ai/chat/completions", down.key, { body: chat(false, { model: "grok-4.3" }) }))).status).toBe(200);
    expect(down.run).toHaveBeenCalledTimes(1);
    expect(down.gatewayRun).toHaveBeenCalledTimes(1);
  });

  it("moves on when an answer opens with an error, even inside a 200 stream", async () => {
    for (const stream of [true, false]) {
      const { w, key, gatewayRun, run } = await ai(GROK_FIRST, "busy");
      const response = await w.fetch(apiRequest("POST", "/v1/ai/chat/completions", key, { body: chat(stream) }));
      expect(response.status).toBe(200);
      expect(await response.text()).toContain('"Hi"');
      expect(gatewayRun).toHaveBeenCalledTimes(1);
      expect(run).toHaveBeenCalledTimes(1);
    }
  });

  it("passes a good stream through byte for byte, and swaps any provider error text for a plain one", async () => {
    const raw = 'data: {"choices":[{"delta":{"content":"Hi"}}]}\n\ndata: [DONE]\n\n';
    const kept = await usableStream(new Response(raw).body!);
    expect(await new Response(kept).text()).toBe(raw);
    expect(await usableStream(new Response("").body!)).toBeNull();
    const late = await new Response(plainErrors(sse([{ choices: [{ delta: { content: "Hi" } }] }, XAI_ERROR]))).text();
    expect(late).not.toContain("service tier");
    expect(late).toContain(AI_BUSY);
    expect(late).toContain('"content":"Hi"');
    const workers = await new Response(openAiStream(workersSse([KIMI_STREAM[1], { error: "upstream exploded at node 7" }]))).text();
    expect(workers).not.toContain("node 7");
    expect(workers).toContain(AI_BUSY);
  });

  it("adds up per-chunk usage when a stream never sends its total", async () => {
    const text = await new Response(openAiStream(workersSse(KIMI_STREAM.slice(0, 3)))).text();
    expect(frames(text).at(-1)).toMatchObject({ choices: [], usage: { prompt_tokens: 900, completion_tokens: 2, total_tokens: 902 } });
    expect(text.match(/\[DONE\]/g)).toHaveLength(1);
  });

  it("reads token counts from answers and streams", async () => {
    expect(tokensOf({ total_tokens: 12 })).toBe(12);
    expect(tokensOf({ prompt_tokens: 10, completion_tokens: 5 })).toBe(15);
    expect(tokensOf(undefined)).toBe(0);
    expect(await streamedTokens(sse([{ choices: [] }, { usage: { total_tokens: 77 } }]))).toBe(77);
    expect(usageOf({ prompt_tokens: 6_814, completion_tokens: 2, total_tokens: 6_816, prompt_tokens_details: { cached_tokens: 6_720 } })).toEqual({ total: 6_816, output: 2, cached: 6_720 });
    expect(usageOf({ prompt_tokens: 10, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 99 } })).toEqual({ total: 15, output: 5, cached: 10 });
    expect(await streamedUsage(sse([{ choices: [] }, { usage: { prompt_tokens: 50, completion_tokens: 3, total_tokens: 53, prompt_tokens_details: { cached_tokens: 40 } } }]))).toEqual({ total: 53, output: 3, cached: 40 });
    const summed = sse([{ id: "a", choices: [{ delta: { content: "o" } }], usage: { prompt_tokens: 50, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 40 } } }, { id: "a", choices: [{ delta: { content: "k" } }], usage: { prompt_tokens: 0, completion_tokens: 1 } }]);
    expect(await streamedUsage(openAiStream(summed))).toEqual({ total: 52, output: 2, cached: 40 });
    expect(chatRequest({ messages: [{ role: "user", content: "x" }], stream: true }, "m")).toMatchObject({ ok: true, request: { model: "m", stream: true, stream_options: { include_usage: true } } });
  });

  it("falls back to Grok when Cloudflare has retired the free model, and the answer is Grok's", async () => {
    const { w, key, gatewayRun, run } = await ai({ XAI_API_KEY: "xai-test" }, "ok", "retired");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const response = await w.fetch(apiRequest("POST", "/v1/ai/chat/completions", key, { body: chat(false, { model: "kimi-k2.6" }) }));
    expect(response.status).toBe(200);
    expect(response.headers.get("x-ai-engine")).toBe("grok");
    expect((await body(response)).choices[0].message.content).toBe("Hi");
    expect(run).toHaveBeenCalledTimes(1);
    expect(gatewayRun).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(`laterdog computers: chat answered by grok after: Cloudflare retired ${AI_WORKERS_MODEL} on 2026-11-20 (5028)`);
  });

  it("names what failed when the free model is retired and Grok refuses, and never calls it busy", async () => {
    for (const stream of [false, true]) {
      const { w, key } = await ai({ XAI_API_KEY: "xai-test" }, "refuses", "retired");
      const response = await w.fetch(apiRequest("POST", "/v1/ai/chat/completions", key, { body: chat(stream, { model: "kimi-k2.6" }) }));
      expect(response.status).toBe(502);
      const { error } = await body(response);
      expect(error.code).toBe("upstream_failed");
      expect(error.message).toBe(`The included models did not answer: Cloudflare retired ${AI_WORKERS_MODEL} on 2026-11-20 (5028); Grok refused the request (400).`);
      expect(error.message).not.toMatch(/busy/i);
    }
  });

  it("sends Grok tool schemas whose patterns it can read, keeping a property named pattern", async () => {
    const tools = [{ type: "function", function: { name: "delegate_cloud_job", parameters: { type: "object", properties: {
      model: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9._:[\\]-]{0,99}$" },
      until: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
      name: { type: "string", pattern: "^(?!guest$)[a-z]+$" },
      pattern: { type: "string", maxLength: 1000 },
      list: { type: "array", items: { type: "string", pattern: "^[[a]$" } },
      either: { anyOf: [{ type: "string", pattern: "^x(?=y)" }, { type: "number" }] },
    }, patternProperties: { "^(?<n>a)$": { type: "string" } }, required: ["model"] } } }];
    const { w, key, gatewayRun } = await ai({ XAI_API_KEY: "xai-test" }, "ok", "retired");
    expect((await w.fetch(apiRequest("POST", "/v1/ai/chat/completions", key, { body: chat(false, { tools }) }))).status).toBe(200);
    const sent = (gatewayRun.mock.calls[0]![0] as { query: { tools: Array<{ function: { parameters: { properties: Record<string, Record<string, unknown>>; patternProperties?: unknown; required: string[] } } }> } }).query.tools[0]!.function.parameters;
    expect(sent.properties.model).toEqual({ type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9._:\\[\\]-]{0,99}$" });
    expect(sent.properties.until).toEqual({ type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" });
    expect(sent.properties.name).toEqual({ type: "string" });
    expect(sent.properties.pattern).toEqual({ type: "string", maxLength: 1000 });
    expect(sent.properties.list).toEqual({ type: "array", items: { type: "string", pattern: "^[\\[a]$" } });
    expect(sent.properties.either).toEqual({ anyOf: [{ type: "string" }, { type: "number" }] });
    expect(sent.patternProperties).toBeUndefined();
    expect(sent.required).toEqual(["model"]);
    expect(tools[0]!.function.parameters.properties.model.pattern).toBe("^[A-Za-z0-9][A-Za-z0-9._:[\\]-]{0,99}$");
  });

  it("keeps patterns that already read the same everywhere, and leaves tools without parameters alone", () => {
    for (const kept of ["^https?://", "^[A-Za-z0-9_+]+$", "^e[0-9]{1,6}$", "^[^\\]]+$", "^[]a]$"]) expect(portablePattern(kept)).toBe(kept === "^[]a]$" ? "^[\\]a]$" : kept);
    expect(portablePattern("^[a-z")).toBeNull();
    expect(portablePattern("(a)\\1")).toBeNull();
    const bare = [{ type: "function", function: { name: "f" } }];
    expect(grokTools(bare)).toEqual(bare);
  });

  it("tells a home whether every configured Workers AI model is still in the catalog", async () => {
    const listed = await ai({}, "ok", "ok", ["@cf/other/model", AI_WORKERS_MODEL, COMPLETE_DEFAULT_MODEL, VOICE_MODEL]);
    const ok = await listed.w.fetch(apiRequest("GET", "/v1/ai/models", listed.key));
    expect(ok.status).toBe(200);
    const payload = await body(ok);
    expect(payload.workers).toEqual({ model: AI_WORKERS_MODEL, listed: true, retiresOn: null });
    expect(payload.grok).toBe(false);
    expect(payload.models).toEqual(expect.arrayContaining([
      { model: AI_WORKERS_MODEL, listed: true, retiresOn: null },
      { model: COMPLETE_DEFAULT_MODEL, listed: true, retiresOn: null },
      { model: VOICE_MODEL, listed: true, retiresOn: null },
      { model: WORKERS_CHOICES["gpt-oss-120b"], listed: false, retiresOn: null },
      { model: TRANSCRIBE_MODEL, listed: false, retiresOn: null },
      { model: DECIDE_MODELS["clef-2"], listed: false, retiresOn: null },
    ]));
    const gone = await ai({ XAI_API_KEY: "xai-test" }, "ok", "retired", ["@cf/other/model"]);
    const gonePayload = await body(await gone.w.fetch(apiRequest("GET", "/v1/ai/models", gone.key)));
    expect(gonePayload.workers).toEqual({ model: AI_WORKERS_MODEL, listed: false, retiresOn: null });
    expect(gonePayload.grok).toBe(true);
    expect((await gone.w.fetch(apiRequest("GET", "/v1/ai/models", trialKey("z")))).status).toBe(401);
    const soon = await catalogStatus({ models: async () => [{ name: "m", properties: [{ property_id: "planned_deprecation_date", value: "2027-01-05" }] }] }, "m");
    expect(soon).toEqual({ model: "m", listed: true, retiresOn: "2027-01-05" });
    const scan = vi.fn(async () => [
      { name: "a", properties: [] },
      { name: "b", properties: [{ property_id: "planned_deprecation_date", value: "2027-01-05" }] },
    ]);
    expect(await catalogStatuses({ models: scan }, ["a", "b", "c", "a"])).toEqual([
      { model: "a", listed: true, retiresOn: null },
      { model: "b", listed: true, retiresOn: "2027-01-05" },
      { model: "c", listed: false, retiresOn: null },
    ]);
    expect(scan).toHaveBeenCalledTimes(1);
    expect(await catalogStatus({ models: async () => { throw new Error("down"); } }, "m")).toEqual({ model: "m", listed: null, retiresOn: null });
  });
});
