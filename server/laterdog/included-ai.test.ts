import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { selectDefaultModelSelection, type SelectableInstance } from "../default-model-selection.ts";
import { buildTurnContext, replaysTranscript } from "../turn-context.ts";
import { recordEvents } from "../testing/events.ts";
import { readJsonLines } from "../testing/json-lines.ts";
import { ensureDirs, instanceConfigs, NATIVE_DIR } from "../config.ts";
import { offeredEffortLevels } from "./effort-levels.ts";
import { INCLUDED_AI_INSTANCE, IncludedAiDriver, includedAiError, includedAiLimit, servedNote } from "./included-ai.ts";
import { NO_FREE_AI } from "./own-ai.ts";

const KEY = `ldt_${"b".repeat(43)}`;
let home: string;
let before: string | undefined;

beforeEach(() => {
  before = process.env.LATERDOG_HOME;
  home = mkdtempSync(join(tmpdir(), "ld-included-ai-"));
  process.env.LATERDOG_HOME = home;
});
afterEach(() => {
  if (before === undefined) delete process.env.LATERDOG_HOME;
  else process.env.LATERDOG_HOME = before;
  rmSync(home, { recursive: true, force: true });
  vi.unstubAllGlobals();
});

const startTrial = () => {
  writeFileSync(join(home, "computers-trial.json"), JSON.stringify({ api: "https://cloud.later.dog/v1", confirmed: true, included: ["decisions", "voice", "ai"] }));
  writeFileSync(join(home, "computers-trial-key"), `${KEY}\n`);
};
const create = () => IncludedAiDriver.create({ instanceId: INCLUDED_AI_INSTANCE, displayName: "later.dog AI", enabled: true, config: {}, environment: {} });

describe("later.dog AI", () => {
  it("is in every fleet, and waits for the free trial without calling anyone", async () => {
    expect(instanceConfigs({} as never)[INCLUDED_AI_INSTANCE]).toMatchObject({ driver: "laterdogAi", displayName: "later.dog" });
    expect(instanceConfigs({} as never)[INCLUDED_AI_INSTANCE]?.icon).toBeUndefined();
    expect(instanceConfigs({} as never).laterdogGrok).toBeUndefined();
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    const instance = await create();
    expect(await instance.snapshot()).toMatchObject({ state: "unavailable", reason: NO_FREE_AI });
    expect(fetcher).not.toHaveBeenCalled();
    await instance.dispose();
  });

  it("folds a saved free Grok account into the later.dog account, which keeps its own name and mark", () => {
    const saved = instanceConfigs({ instances: {
      claude: { driver: "claudeAgent" },
      grok: { driver: "grokAgent", displayName: "Grok" },
      laterdogAi: { driver: "laterdogAi", displayName: "DeepSeek (free)", icon: { kind: "preset", preset: "deepseek" } },
      laterdogGrok: { driver: "laterdogGrok", displayName: "Grok (free)", icon: { kind: "preset", preset: "xai" } },
    } } as never);
    expect(saved.laterdogGrok).toBeUndefined();
    expect(saved.laterdogAi).toMatchObject({ driver: "laterdogAi", displayName: "later.dog" });
    expect(saved.laterdogAi?.icon).toBeUndefined();
    expect(saved.grok).toMatchObject({ driver: "grokAgent", displayName: "Grok" });
  });

  it.each([["DeepSeek V4.1 Flash", "kimi-k2.6"], ["Grok", "grok-4.3"]] as const)("%s gets the kept history once on the first turn after a rewind", async (_name, model) => {
    const bodies: Array<{ messages: Array<{ role: string; content: unknown }> }> = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\ndata: [DONE]\n',
        { status: 200, headers: { "content-type": "text/event-stream" } });
    }));
    startTrial();
    const instance = await IncludedAiDriver.create({ instanceId: "included", displayName: "included", enabled: true, config: {}, environment: {} });
    const transcript = [{ role: "user" as const, text: "KEPT_QUESTION" }, { role: "assistant" as const, text: "KEPT_ANSWER" }];
    const { turnText } = buildTurnContext({ text: "REPLACEMENT", transcript, rewound: true, fresh: false, externallyUpdated: false,
      replaysNatively: replaysTranscript(instance.adapter.capabilities) });
    const recorder = recordEvents(instance.adapter);
    await instance.adapter.sendTurn({ threadId: "t", text: turnText, transcript, model });
    await recorder.until((event) => event.type === "turn.completed");
    recorder.stop();
    const sent = JSON.stringify(bodies.at(-1)?.messages);
    expect(sent.split("KEPT_QUESTION").length - 1).toBe(1);
    expect(sent.split("KEPT_ANSWER").length - 1).toBe(1);
    expect(bodies.at(-1)?.messages.at(-1)).toEqual({ role: "user", content: "REPLACEMENT" });
    await instance.dispose();
  });

  it("answers through later.dog's relay with the trial key once the trial is live", async () => {
    const fetcher = vi.fn(async () => Response.json({ choices: [{ message: { role: "assistant", content: "Hi!" } }], usage: { prompt_tokens: 5, completion_tokens: 2 } }));
    vi.stubGlobal("fetch", fetcher);
    const instance = await create();
    startTrial();
    expect((await instance.snapshot()).state).toBe("available");
    const text = await instance.generateText?.({ prompt: "Say hi", model: "kimi-k2.6" } as never);
    expect(String(text)).toContain("Hi!");
    const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://cloud.later.dog/v1/ai/chat/completions");
    expect(new Headers(init.headers).get("authorization")).toBe(`Bearer ${KEY}`);
    await instance.dispose();
  });
});

describe("the engine a new dog gets", () => {
  const engine = (instanceId: string, driverKind: string): SelectableInstance => ({
    instanceId, driverKind, snapshot: { state: "available", authenticated: true } as never, models: { default: "m", options: [{ id: "m", label: "m" }] },
  });
  it("is later.dog AI only when nothing of the person's own can run", () => {
    expect(selectDefaultModelSelection([engine(INCLUDED_AI_INSTANCE, "laterdogAi"), engine("codex", "codex")]).instanceId).toBe("codex");
    expect(selectDefaultModelSelection([engine(INCLUDED_AI_INSTANCE, "laterdogAi"), engine("claude", "claudeAgent")]).instanceId).toBe("claude");
    expect(selectDefaultModelSelection([engine(INCLUDED_AI_INSTANCE, "laterdogAi")]).instanceId).toBe(INCLUDED_AI_INSTANCE);
  });
});

describe("when later.dog AI can't answer", () => {
  it("says what happened and what to do next, never a raw HTTP error", () => {
    expect(includedAiError(429, JSON.stringify({ error: { code: "daily_limit", message: "x" } }))).toContain("used today's included messages");
    expect(includedAiError(503, JSON.stringify({ error: { code: "busy_today", message: "x" } }))).toContain("at today's limit for everyone");
    expect(includedAiError(401, "{}")).toBe("Your free trial has ended. Sign in to Claude, ChatGPT, Grok or Cursor to keep going.");
    expect(includedAiError(503, "{}")).toContain("busy right now");
    expect(includedAiError(413, JSON.stringify({ error: { code: "too_large" } }))).toContain("too much for the included model");
    expect(includedAiError(413, JSON.stringify({ error: { code: "prompt_too_large" } }))).toBe("This chat is now too long for the included model. Start a new chat, or sign in to Claude, ChatGPT, Grok or Cursor to keep going here.");
    expect(includedAiError(400, "{}")).toBeUndefined();
    expect(includedAiError(403, JSON.stringify({ error: { code: "own_key_required", message: "x" } }))).toBe(NO_FREE_AI);
  });

  it("names what failed when the free models do not answer, and keeps 'busy' for when they are only busy", () => {
    const failed = includedAiError(502, JSON.stringify({ error: { code: "upstream_failed", message: "The free models did not answer: Cloudflare retired @cf/moonshotai/kimi-k2.6 on 2026-11-20 (5028); Grok refused the request (400)." } }));
    expect(failed).toBe("The free models did not answer: Cloudflare retired @cf/moonshotai/kimi-k2.6 on 2026-11-20 (5028); Grok refused the request (400). Try again in a few minutes, or sign in to Claude, ChatGPT, Grok or Cursor.");
    expect(failed).not.toMatch(/busy/i);
    expect(includedAiError(502, "<html>Bad gateway</html>")).toBe("The included model service answered 502. Try again in a few minutes, or sign in to Claude, ChatGPT, Grok or Cursor.");
    expect(includedAiError(500, "")).not.toMatch(/busy/i);
    expect(includedAiError(503, JSON.stringify({ error: { code: "busy", message: "The free models are busy: Grok is at capacity (429)." } }))).toBe("The free models are busy: Grok is at capacity (429). Try again in a few minutes, or sign in to Claude, ChatGPT, Grok or Cursor.");
    expect(includedAiError(429, "{}")).toContain("busy right now");
  });

  it("never tells someone on a later.dog Cloud home that a free trial ended or needs starting", async () => {
    const role = process.env.LATERDOG_CLOUD_ROLE;
    process.env.LATERDOG_CLOUD_ROLE = "home";
    try {
      expect(includedAiError(401, "{}")).toBe("Your later.dog Cloud is renewing. Try again a little later, or sign in to Claude, ChatGPT, Grok or Cursor, or add your own API key.");
      const instance = await create();
      const { reason } = await instance.snapshot();
      expect(reason).toBe("Your later.dog Cloud is still being set up. Try again in a minute, or sign in to Claude, ChatGPT, Grok or Cursor, or add your own API key.");
      await instance.dispose();
    } finally {
      if (role === undefined) delete process.env.LATERDOG_CLOUD_ROLE;
      else process.env.LATERDOG_CLOUD_ROLE = role;
    }
  });

  it("offers every free model in one later.dog account, naming Grok without a version the service may not run", () => {
    expect(IncludedAiDriver.metadata.displayName).toBe("later.dog");
    expect(IncludedAiDriver.models.options.map((option) => option.label)).toEqual(["DeepSeek V4.1 Flash", "GPT-OSS 120B", "Qwen 3.8 27B", "Grok"]);
  });

  it("offers each free model the thinking it takes, keeps today's as the default, and offers none for Grok", async () => {
    const instance = await create();
    expect(instance.adapter.capabilities.effortLevels).toEqual(["none", "low", "medium", "high", "xhigh", "max"]);
    const offered = Object.fromEntries(instance.models.options.map((option) => [option.label, { levels: offeredEffortLevels(instance, option.id), start: option.defaultEffort }]));
    expect(offered).toEqual({
      "DeepSeek V4.1 Flash": { levels: ["none", "low", "high", "max"], start: "none" },
      "GPT-OSS 120B": { levels: ["low", "medium", "high"], start: "medium" },
      "Qwen 3.8 27B": { levels: ["none", "low", "medium", "xhigh"], start: "xhigh" },
      Grok: { levels: [], start: undefined },
    });
    await instance.dispose();
  });

  it.each([["high", { reasoning_effort: "high" }], ["none", { reasoning_effort: "none" }], [undefined, {}]] as const)("asks the free model for the thinking a dog has (%s)", async (effort, expected) => {
    const bodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return new Response('data: {"choices":[{"delta":{"reasoning_content":"counting","content":"ok"}}]}\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\ndata: [DONE]\n',
        { status: 200, headers: { "content-type": "text/event-stream" } });
    }));
    startTrial();
    const instance = await create();
    const recorder = recordEvents(instance.adapter);
    await instance.adapter.sendTurn({ threadId: "t", text: "How many?", model: "kimi-k2.6", ...(effort ? { effort } : {}) });
    await recorder.until((event) => event.type === "turn.completed");
    recorder.stop();
    const { messages: _messages, model: _model, stream: _stream, tools: _tools, ...extra } = bodies[0]!;
    expect(extra).toEqual(expected);
    await instance.dispose();
  });

  it("does not call a running trial ended when its free model was withdrawn in the middle of a reply", () => {
    writeFileSync(join(home, "computers-trial.json"), JSON.stringify({ api: "https://cloud.later.dog/v1", confirmed: true, included: ["decisions"] }));
    expect(includedAiError(401, "{}")).toBe(NO_FREE_AI);
  });

  it("says the trial has ended instead of offering one that's gone", async () => {
    writeFileSync(join(home, "computers-trial.json"), JSON.stringify({ api: "https://cloud.later.dog/v1", confirmed: true, ended: true }));
    const instance = await create();
    expect((await instance.snapshot()).reason).toContain("has ended");
    await instance.dispose();
  });
});

describe("the free models' daily limits", () => {
  const at = Date.parse("2026-12-12T21:15:23Z");
  const answer = (code: string) => JSON.stringify({ error: { code, message: "x" } });

  it("are usage limits that end at midnight UTC, for this home or for everyone", () => {
    expect(includedAiLimit(429, answer("daily_limit"), at)).toEqual({ kind: "daily", resetsAt: "2026-12-13T00:00:00.000Z", scope: "model" });
    expect(includedAiLimit(503, answer("busy_today"), at)).toEqual({ kind: "daily", resetsAt: "2026-12-13T00:00:00.000Z", scope: "model" });
  });

  it("end the turn with the limit and when it resets, asked once and never retried", async () => {
    const fetcher = vi.fn(async () => Response.json({ error: { code: "daily_limit", message: "This installation has used today's allowance. It resets at midnight UTC." } }, { status: 429 }));
    vi.stubGlobal("fetch", fetcher);
    startTrial();
    const instance = await create();
    const recorder = recordEvents(instance.adapter);
    await instance.adapter.sendTurn({ threadId: "t", text: "check the verify endpoint" });
    const done = await recorder.until((event) => event.type === "turn.completed");
    recorder.stop();
    const failed = recorder.events.find((event) => event.type === "runtime.error");
    expect(failed).toMatchObject({ message: expect.stringContaining("used today's included messages"), quota: { kind: "daily", resetsAt: expect.stringMatching(/T00:00:00\.000Z$/) } });
    expect(Date.parse((failed as { quota: { resetsAt: string } }).quota.resetsAt) - Date.now()).toBeLessThanOrEqual(24 * 60 * 60_000);
    expect(done).toMatchObject({ ok: false });
    expect(recorder.events.some((event) => event.type === "turn.retrying")).toBe(false);
    expect(fetcher).toHaveBeenCalledTimes(1);
    await instance.dispose();
  });

  it("leave a busy model, an ended trial and anything else to their own words", () => {
    expect(includedAiLimit(429, "", at)).toBeUndefined();
    expect(includedAiLimit(429, answer("rate_limited"), at)).toBeUndefined();
    expect(includedAiLimit(401, answer("unauthorized"), at)).toBeUndefined();
    expect(includedAiLimit(503, answer("busy"), at)).toBeUndefined();
    expect(includedAiLimit(429, "not json", at)).toBeUndefined();
  });
});

describe("which model answered a free turn", () => {
  const GROK = "grok-4-1-fast-reasoning";
  const DEEPSEEK = "@cf/deepseek-ai/deepseek-v4.1-flash-1017";
  const HAIKU = "claude-haiku-5-5";
  const USED_UP = "Today's included Grok is used up or unavailable, so DeepSeek V4.1 Flash is answering.";
  const GROK_BACK = { back: "Grok is answering again." };

  it.each([
    ["grok-4.3", { engine: "grok", model: GROK }, GROK_BACK],
    ["grok-4.3", { engine: "workers", model: DEEPSEEK }, { label: "DeepSeek V4.1 Flash", notice: USED_UP }],
    ["grok-4.3", { engine: "workers" }, { label: "DeepSeek V4.1 Flash", notice: USED_UP }],
    ["grok-4.3", { engine: "workers", model: "@cf/some-lab/other-model" }, { label: "@cf/some-lab/other-model", notice: "Today's included Grok is used up or unavailable, so another included model is answering." }],
    ["grok-4.3", { engine: "anthropic", model: HAIKU }, { label: "Claude Haiku 5.5", notice: "Claude Haiku 5.5 is answering instead of Grok." }],
    ["grok-4.3", { model: GROK }, undefined],
    ["grok-4.3", {}, undefined],
    ["kimi-k2.6", { engine: "workers", model: DEEPSEEK }, { back: "DeepSeek V4.1 Flash is answering again." }],
    ["gpt-oss-120b", { engine: "workers", model: "@cf/openai/gpt-oss-120b" }, { back: "GPT-OSS 120B is answering again." }],
    ["gpt-oss-120b", { engine: "workers" }, { back: "GPT-OSS 120B is answering again." }],
    ["gpt-oss-120b", { engine: "workers", model: "@cf/some-lab/other-model" }, undefined],
    ["gpt-oss-120b", { engine: "workers", model: DEEPSEEK }, { label: "DeepSeek V4.1 Flash", notice: "DeepSeek V4.1 Flash is answering instead of GPT-OSS 120B." }],
    ["kimi-k2.6", { engine: "grok", model: GROK }, { label: "Grok", notice: "Grok is answering instead of DeepSeek V4.1 Flash." }],
    ["someday-model", { engine: "grok", model: GROK }, { label: "Grok", notice: "Grok is answering instead of the included model." }],
    ["kimi-k2.6", { engine: "anthropic", model: HAIKU }, { label: "Claude Haiku 5.5", notice: "Claude Haiku 5.5 is answering instead of DeepSeek V4.1 Flash." }],
    ["kimi-k2.6", { engine: "anthropic" }, { label: "Claude", notice: "Claude is answering instead of DeepSeek V4.1 Flash." }],
    ["kimi-k2.6", { model: DEEPSEEK }, undefined],
    ["kimi-k2.6", { engine: "elsewhere", model: "x" }, undefined],
  ] as const)("asked for %s, answered by %j", (asked, served, note) => {
    expect(servedNote(served, asked)).toEqual(note);
  });

  const stream = (model: string | undefined) => [
    `data: ${JSON.stringify({ ...(model ? { model } : {}), choices: [{ index: 0, delta: { content: "Hello" } }] })}`,
    `data: ${JSON.stringify({ ...(model ? { model } : {}), choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 4, completion_tokens: 1 } })}`,
    "data: [DONE]", "",
  ].join("\n");

  const answeredBy = (engine: string | undefined, model: string | undefined, json = false) => vi.fn(async () => {
    const headers: Record<string, string> = { "content-type": json ? "application/json" : "text/event-stream" };
    if (engine) headers["x-ai-engine"] = engine;
    return json
      ? new Response(JSON.stringify({ ...(model ? { model } : {}), choices: [{ message: { role: "assistant", content: "Hello" }, finish_reason: "stop" }], usage: { prompt_tokens: 4, completion_tokens: 1 } }), { status: 200, headers })
      : new Response(stream(model), { status: 200, headers });
  });

  it.each([
    ["laterdogAi", "grok-4.3", "grok", GROK, false, undefined, { engine: "grok", model: GROK }],
    ["laterdogAi", "grok-4.3", "workers", DEEPSEEK, false, USED_UP, { engine: "workers", model: DEEPSEEK, label: "DeepSeek V4.1 Flash" }],
    ["laterdogAi", "grok-4.3", "workers", DEEPSEEK, true, USED_UP, { engine: "workers", model: DEEPSEEK, label: "DeepSeek V4.1 Flash" }],
    ["laterdogAi", "grok-4.3", "anthropic", HAIKU, false, "Claude Haiku 5.5 is answering instead of Grok.", { engine: "anthropic", model: HAIKU, label: "Claude Haiku 5.5" }],
    ["laterdogAi", "grok-4.3", undefined, GROK, false, undefined, { model: GROK }],
    ["laterdogAi", "kimi-k2.6", "workers", DEEPSEEK, false, undefined, { engine: "workers", model: DEEPSEEK }],
    ["laterdogAi", "gpt-oss-120b", "grok", GROK, false, "Grok is answering instead of GPT-OSS 120B.", { engine: "grok", model: GROK, label: "Grok" }],
    ["laterdogAi", "kimi-k2.6", "anthropic", HAIKU, true, "Claude Haiku 5.5 is answering instead of DeepSeek V4.1 Flash.", { engine: "anthropic", model: HAIKU, label: "Claude Haiku 5.5" }],
    ["laterdogAi", "kimi-k2.6", undefined, undefined, false, undefined, undefined],
  ] as const)("%s asked for %s and answered by %s says so on the turn and in the log", async (driverKind, model, engine, served, json, notice, servedBy) => {
    vi.stubGlobal("fetch", answeredBy(engine, served, json));
    startTrial();
    ensureDirs();
    const threadId = `served-${driverKind}-${model}-${engine ?? "none"}-${json ? "json" : "sse"}`;
    const instance = await IncludedAiDriver.create({ instanceId: driverKind, displayName: driverKind, enabled: true, config: {}, environment: {} });
    const recorder = recordEvents(instance.adapter);
    await instance.adapter.sendTurn({ threadId, text: "hi", model });
    const completed = await recorder.until((event) => event.type === "turn.completed");
    recorder.stop();
    await instance.dispose();
    expect(completed).toMatchObject({ ok: true });
    expect(completed.type === "turn.completed" ? completed.servedBy : "not completed").toEqual(servedBy);
    expect(recorder.events.filter((event) => event.type === "runtime.notice").map((event) => event.type === "runtime.notice" && event.message)).toEqual(notice ? [notice] : []);
    expect(recorder.events.some((event) => event.type === "runtime.error")).toBe(false);
    const incoming = readJsonLines(join(NATIVE_DIR, `${threadId}.ndjson`)).filter((entry) => entry.dir === "in");
    expect(incoming.at(-1)?.msg).toEqual({ text: "Hello", usage: { input: 4, output: 1 }, ...(engine ? { engine } : {}), ...(served ? { model: served } : {}) });
  });

  it("says a fallback once in a chat, says when free Grok is back, and says the next fallback again", async () => {
    const answers = [["workers", DEEPSEEK], ["workers", DEEPSEEK], ["grok", GROK], ["grok", GROK], ["workers", DEEPSEEK]] as const;
    let call = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      const [engine, model] = answers[Math.min(call++, answers.length - 1)];
      return new Response(stream(model), { status: 200, headers: { "content-type": "text/event-stream", "x-ai-engine": engine } });
    }));
    startTrial();
    ensureDirs();
    const instance = await IncludedAiDriver.create({ instanceId: INCLUDED_AI_INSTANCE, displayName: "later.dog", enabled: true, config: {}, environment: {} });
    const said: string[][] = [];
    for (let turn = 0; turn < answers.length; turn++) {
      const recorder = recordEvents(instance.adapter);
      await instance.adapter.sendTurn({ threadId: "served-once", text: `hi ${turn}`, model: "grok-4.3" });
      await recorder.until((event) => event.type === "turn.completed");
      recorder.stop();
      said.push(recorder.events.flatMap((event) => event.type === "runtime.notice" ? [event.message] : []));
    }
    await instance.dispose();
    expect(said).toEqual([[USED_UP], [], [GROK_BACK.back], [], [USED_UP]]);
  });

  it("counts the turn and leaves the free engine ready when another model answered", async () => {
    vi.stubGlobal("fetch", answeredBy("workers", DEEPSEEK));
    startTrial();
    const instance = await IncludedAiDriver.create({ instanceId: INCLUDED_AI_INSTANCE, displayName: "later.dog", enabled: true, config: {}, environment: {} });
    const recorder = recordEvents(instance.adapter);
    await instance.adapter.sendTurn({ threadId: "served-counted", text: "hi" });
    const completed = await recorder.until((event) => event.type === "turn.completed");
    recorder.stop();
    expect(completed).toMatchObject({ ok: true });
    expect(recorder.events.find((event) => event.type === "thread.token-usage.updated")).toMatchObject({ input: 4, output: 1 });
    expect(recorder.events.some((event) => event.type === "runtime.error")).toBe(false);
    expect((await instance.snapshot()).state).toBe("available");
    await instance.dispose();
  });
});
