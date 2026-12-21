import { FREE_MODEL_EFFORT, STANDING_FREE_MODEL } from "../../../../shared/free-models";
import type { Refusal } from "./auth";

export const AI_MAX_BODY_BYTES = 1024 * 1024;
export const AI_MAX_PROMPT_TOKENS = 100_000;
export const AI_TOKENS_PER_DAY = 1_500_000;
export const AI_TRIAL_TOKENS_PER_DAY = 300_000;
export const AI_TOKENS_TOTAL_PER_DAY = 100_000_000;
export const GROK_TOKENS_PER_DAY = 200_000;
export const GROK_TOKENS_TOTAL_PER_DAY = 20_000_000;
export const AI_DEFAULT_MODEL = "grok-4-1-fast-reasoning";
export const AI_WORKERS_MODEL = "@cf/deepseek-ai/deepseek-v4.1-flash-1214";
export const AI_BUSY = "later.dog AI is busy right now. Try again in a minute.";
export const AI_BUSY_ERROR = { message: AI_BUSY, type: "server_error", code: "upstream_failed" };
export const AI_MAX_OUTPUT_TOKENS = 8_000;
export const WORKERS_MAX_OUTPUT_TOKENS = 32_000;
const MAX_MESSAGES = 1_000;
const MAX_TOOLS = 256;
const PASSED = ["messages", "tools", "tool_choice", "parallel_tool_calls", "temperature", "top_p", "response_format", "stop", "seed", "reasoning_effort"] as const;

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const count = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0);
const refuse = (message: string): { ok: false; refusal: Refusal } => ({ ok: false, refusal: { status: 400, code: "invalid_request", message } });

export type ChatRequest = Record<string, unknown> & { model: string; stream: boolean };

const INLINE_IMAGE_URL = /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/]*={0,2}$/;

const isInlineImageUrl = (url: unknown): boolean => typeof url === "string" && INLINE_IMAGE_URL.test(url);

const isAllowedPart = (part: unknown): boolean =>
  isRecord(part) && ((part.type === "text" && typeof part.text === "string") || (part.type === "image_url" && isRecord(part.image_url) && isInlineImageUrl(part.image_url.url)));

const hasAllowedContent = (message: Record<string, unknown>): boolean =>
  message.content === undefined || message.content === null || typeof message.content === "string" || (Array.isArray(message.content) && message.content.every(isAllowedPart));

export function chatRequest(body: unknown, model: string): { ok: true; request: ChatRequest } | { ok: false; refusal: Refusal } {
  if (!isRecord(body)) return refuse("Send a chat completion request.");
  const messages = body.messages;
  if (!Array.isArray(messages) || messages.length === 0 || messages.length > MAX_MESSAGES || !messages.every(isRecord)) {
    return refuse(`Send 1 to ${MAX_MESSAGES} messages.`);
  }
  if (!messages.every(hasAllowedContent)) return refuse("Message content can be text and inline PNG, JPEG, WebP or GIF images sent as base64 data URLs.");
  if (body.tools !== undefined && (!Array.isArray(body.tools) || body.tools.length > MAX_TOOLS)) return refuse(`Send at most ${MAX_TOOLS} tools.`);
  const stream = body.stream === true;
  const request: ChatRequest = { model, stream };
  for (const field of PASSED) if (body[field] !== undefined) request[field] = body[field];
  const asked = typeof body.max_tokens === "number" ? body.max_tokens : typeof body.max_completion_tokens === "number" ? body.max_completion_tokens : WORKERS_MAX_OUTPUT_TOKENS;
  request.max_tokens = Math.max(1, Math.min(WORKERS_MAX_OUTPUT_TOKENS, Math.floor(asked)));
  if (stream) request.stream_options = { include_usage: true };
  return { ok: true, request };
}

export function tokensOf(usage: unknown): number {
  if (!isRecord(usage)) return 0;
  const total = usage.total_tokens;
  if (typeof total === "number" && Number.isFinite(total) && total > 0) return Math.ceil(total);
  return Math.ceil(count(usage.prompt_tokens) + count(usage.completion_tokens));
}

export type TokenUsage = { total: number; output: number; cached: number };

export const NO_USAGE: TokenUsage = { total: 0, output: 0, cached: 0 };

function cachedPromptTokens(usage: Record<string, unknown>): number {
  const details = usage.prompt_tokens_details;
  return isRecord(details) ? Math.ceil(count(details.cached_tokens)) : 0;
}

export function usageOf(usage: unknown): TokenUsage {
  const total = tokensOf(usage);
  if (!isRecord(usage)) return { total, output: 0, cached: 0 };
  const output = Math.min(total, Math.ceil(count(usage.completion_tokens)));
  return { total, output, cached: Math.min(total - output, cachedPromptTokens(usage)) };
}

export async function streamedUsage(stream: ReadableStream<Uint8Array>): Promise<TokenUsage> {
  const reader = stream.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  let usage: TokenUsage = NO_USAGE;
  const take = (line: string) => {
    const data = line.startsWith("data:") ? line.slice(5).trim() : "";
    if (!data || data === "[DONE]") return;
    try {
      const chunk = JSON.parse(data) as { usage?: unknown };
      const counted = usageOf(chunk.usage);
      if (counted.total > 0) usage = counted;
    } catch {
      return;
    }
  };
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += value;
    let end = buffer.indexOf("\n");
    while (end >= 0) {
      take(buffer.slice(0, end).trim());
      buffer = buffer.slice(end + 1);
      end = buffer.indexOf("\n");
    }
  }
  take(buffer.trim());
  return usage;
}

export async function streamedTokens(stream: ReadableStream<Uint8Array>): Promise<number> {
  return (await streamedUsage(stream)).total;
}

export const outputCapped = (request: ChatRequest, cap: number): ChatRequest =>
  typeof request.max_tokens === "number" && request.max_tokens > cap ? { ...request, max_tokens: cap } : request;

const QWEN = "qwen3.8-27b";
const GPT_OSS = "gpt-oss-120b";

export function workersThinking(asked: string, effort: unknown): Record<string, unknown> {
  const id = choosesWorkersModel(asked) ? asked : STANDING_FREE_MODEL;
  const offered: readonly string[] = FREE_MODEL_EFFORT[id].levels;
  if (typeof effort === "string" && effort !== "none" && offered.includes(effort)) return { reasoning_effort: effort };
  if (id === STANDING_FREE_MODEL) return { chat_template_kwargs: { thinking: false } };
  return id === QWEN && effort === "none" ? { chat_template_kwargs: { enable_thinking: false } } : {};
}

const withWrittenContent = (messages: unknown): unknown =>
  Array.isArray(messages) ? messages.map((message: unknown) => (isRecord(message) && message.content === null ? { ...message, content: "" } : message)) : messages;

export function workersInput(request: ChatRequest, asked = ""): Record<string, unknown> {
  const input: Record<string, unknown> = { ...request };
  delete input.model;
  delete input.reasoning_effort;
  if (asked === GPT_OSS) input.messages = withWrittenContent(request.messages);
  return { ...input, ...workersThinking(asked, request.reasoning_effort) };
}


export function openAiStream(stream: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let buffer = "";
  let head: Record<string, unknown> = {};
  let usage: unknown = null;
  let done = false;
  const summed = { prompt_tokens: 0, completion_tokens: 0, cached_tokens: 0 };
  const send = (controller: TransformStreamDefaultController<Uint8Array>, chunk: unknown) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
  const finish = (controller: TransformStreamDefaultController<Uint8Array>) => {
    if (done) return;
    done = true;
    const total = usage ?? { prompt_tokens: summed.prompt_tokens, completion_tokens: summed.completion_tokens, total_tokens: summed.prompt_tokens + summed.completion_tokens, prompt_tokens_details: { cached_tokens: summed.cached_tokens } };
    send(controller, { ...head, object: "chat.completion.chunk", choices: [], usage: total });
    controller.enqueue(encoder.encode("data: [DONE]\n\n"));
  };
  const take = (line: string, controller: TransformStreamDefaultController<Uint8Array>) => {
    if (!line.startsWith("data:")) return;
    const data = line.slice(5).trim();
    if (data === "[DONE]") return finish(controller);
    let chunk: unknown;
    try {
      chunk = JSON.parse(data);
    } catch {
      return;
    }
    if (!isRecord(chunk)) return;
    if (!Array.isArray(chunk.choices)) {
      if (isRecord(chunk.usage)) usage = chunk.usage;
      else send(controller, chunk.error !== undefined ? { error: AI_BUSY_ERROR } : chunk);
      return;
    }
    if (isRecord(chunk.usage)) {
      summed.prompt_tokens += count(chunk.usage.prompt_tokens);
      summed.completion_tokens += count(chunk.usage.completion_tokens);
      summed.cached_tokens += cachedPromptTokens(chunk.usage);
    }
    head = { id: chunk.id, created: chunk.created, model: chunk.model };
    if (chunk.choices.length === 0) return;
    const rest: Record<string, unknown> = { ...chunk };
    delete rest.usage;
    delete rest.p;
    send(controller, rest);
  };
  return stream.pipeThrough(new TextDecoderStream()).pipeThrough(new TransformStream<string, Uint8Array>({
    transform(text, controller) {
      buffer += text;
      let end = buffer.indexOf("\n");
      while (end >= 0) {
        take(buffer.slice(0, end).trim(), controller);
        buffer = buffer.slice(end + 1);
        end = buffer.indexOf("\n");
      }
    },
    flush(controller) {
      take(buffer.trim(), controller);
      finish(controller);
    },
  }));
}

export function plainErrors(stream: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let buffer = "";
  const line = (text: string) => {
    const data = text.trim().startsWith("data:") ? text.trim().slice(5).trim() : "";
    if (!data.startsWith("{")) return text;
    try {
      const chunk: unknown = JSON.parse(data);
      return isRecord(chunk) && chunk.error !== undefined ? `data: ${JSON.stringify({ error: AI_BUSY_ERROR })}` : text;
    } catch {
      return text;
    }
  };
  return stream.pipeThrough(new TextDecoderStream()).pipeThrough(new TransformStream<string, Uint8Array>({
    transform(text, controller) {
      buffer += text;
      const end = buffer.lastIndexOf("\n");
      if (end < 0) return;
      controller.enqueue(encoder.encode(buffer.slice(0, end + 1).split("\n").map(line).join("\n")));
      buffer = buffer.slice(end + 1);
    },
    flush(controller) {
      if (buffer) controller.enqueue(encoder.encode(line(buffer)));
    },
  }));
}

type Frame = "pending" | "ok" | "error";

function firstFrame(text: string): Frame {
  const lines = text.split("\n");
  lines.pop();
  for (const raw of lines) {
    const line = raw.trim();
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (!data) continue;
    if (data === "[DONE]") return "error";
    try {
      const chunk: unknown = JSON.parse(data);
      return isRecord(chunk) && chunk.error !== undefined ? "error" : "ok";
    } catch {
      return "ok";
    }
  }
  return "pending";
}

export async function usableStream(stream: ReadableStream<Uint8Array>): Promise<ReadableStream<Uint8Array> | null> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const seen: Uint8Array[] = [];
  let text = "";
  let frame: Frame = "pending";
  let ended = false;
  while (frame === "pending" && text.length < 65_536) {
    const { value, done } = await reader.read();
    if (done) {
      ended = true;
      break;
    }
    seen.push(value);
    text += decoder.decode(value, { stream: true });
    frame = firstFrame(text);
  }
  if (frame === "error" || (frame === "pending" && ended)) {
    await reader.cancel().catch(() => {});
    return null;
  }
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of seen) controller.enqueue(chunk);
    },
    async pull(controller) {
      const { value, done } = await reader.read();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
}

const SCHEMA_ONE = ["items", "not", "additionalProperties", "additionalItems", "contains", "propertyNames", "if", "then", "else", "unevaluatedItems", "unevaluatedProperties"] as const;
const SCHEMA_LIST = ["anyOf", "oneOf", "allOf", "prefixItems"] as const;
const SCHEMA_MAP = ["properties", "$defs", "definitions", "dependentSchemas"] as const;
const UNPORTABLE_REGEX = /\(\?<?[=!]|\\[1-9]|\\k<|\(\?<[A-Za-z]/;

export function portablePattern(pattern: string): string | null {
  let out = "";
  let inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i]!;
    if (char === "\\") {
      out += char + (pattern[i + 1] ?? "");
      i++;
      continue;
    }
    if (inClass && char === "[") {
      out += "\\[";
      continue;
    }
    if (char === "[" && !inClass) {
      inClass = true;
      out += char;
      if (pattern[i + 1] === "^") out += pattern[++i];
      if (pattern[i + 1] === "]") {
        out += "\\]";
        i++;
      }
      continue;
    }
    if (char === "]" && inClass) inClass = false;
    out += char;
  }
  if (inClass || UNPORTABLE_REGEX.test(out)) return null;
  try {
    new RegExp(out, "u");
  } catch {
    return null;
  }
  return out;
}

export function grokSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(grokSchema);
  if (!isRecord(schema)) return schema;
  const out: Record<string, unknown> = { ...schema };
  if (typeof out.pattern === "string") {
    const kept = portablePattern(out.pattern);
    if (kept === null) delete out.pattern;
    else out.pattern = kept;
  }
  if (isRecord(out.patternProperties)) {
    const entries = Object.entries(out.patternProperties).map(([key, value]) => [portablePattern(key), grokSchema(value)] as const);
    if (entries.every(([key]) => key !== null)) out.patternProperties = Object.fromEntries(entries);
    else delete out.patternProperties;
  }
  for (const field of SCHEMA_ONE) if (isRecord(out[field]) || Array.isArray(out[field])) out[field] = grokSchema(out[field]);
  for (const field of SCHEMA_LIST) if (Array.isArray(out[field])) out[field] = (out[field] as unknown[]).map(grokSchema);
  for (const field of SCHEMA_MAP) {
    const map = out[field];
    if (isRecord(map)) out[field] = Object.fromEntries(Object.entries(map).map(([key, value]) => [key, grokSchema(value)]));
  }
  return out;
}

export function grokTools(tools: unknown): unknown {
  if (!Array.isArray(tools)) return tools;
  return tools.map((tool) => {
    if (!isRecord(tool) || !isRecord(tool.function) || tool.function.parameters === undefined) return tool;
    return { ...tool, function: { ...tool.function, parameters: grokSchema(tool.function.parameters) } };
  });
}

function grokQuery(request: ChatRequest): ChatRequest {
  const query: ChatRequest = { ...request };
  delete query.reasoning_effort;
  if (query.tools !== undefined) query.tools = grokTools(query.tools);
  return query;
}

export function grokRequest(asked: ChatRequest, key: string) {
  const request = outputCapped(asked, AI_MAX_OUTPUT_TOKENS);
  return {
    provider: "grok",
    endpoint: "v1/chat/completions",
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
      "cf-aig-collect-log": false,
      "cf-aig-request-timeout": 120_000,
    },
    query: grokQuery(request),
  };
}

export type ChatFailure = { failed: string; busy: boolean };

type WorkersChoice = Exclude<keyof typeof FREE_MODEL_EFFORT, typeof STANDING_FREE_MODEL>;

export const WORKERS_CHOICES: Readonly<Record<WorkersChoice, string>> = {
  "glm-5.3": "@cf/zai-org/glm-5.3",
  [GPT_OSS]: "@cf/openai/gpt-oss-120b",
  [QWEN]: "@cf/qwen/qwen3.8-27b",
};

export const choosesWorkersModel = (asked: string): asked is WorkersChoice => Object.hasOwn(WORKERS_CHOICES, asked);

export const workersModelFor = (asked: string, standing: string) => (choosesWorkersModel(asked) ? WORKERS_CHOICES[asked] : standing);

export const asksWorkers = (asked: string) => asked.startsWith("kimi") || asked.startsWith("deepseek") || choosesWorkersModel(asked);

export function providerFailure(name: string, status: number): ChatFailure {
  if (status === 429) return { failed: `${name} is at capacity (429)`, busy: true };
  if (status === 401 || status === 403) return { failed: `${name} refused later.dog's key (${status})`, busy: false };
  if (status === 404) return { failed: `${name} has no such model (404)`, busy: false };
  if (status >= 400 && status < 500) return { failed: `${name} refused the request (${status})`, busy: false };
  return { failed: `${name} failed (${status})`, busy: status === 503 };
}

const WORKERS_ERROR = /^\s*(\d{4})\s*:/;
const RETIRED_ON = /deprecated on (\d{4}-\d{2}-\d{2})/;

export function workersFailure(model: string, message: string): ChatFailure {
  const code = WORKERS_ERROR.exec(message)?.[1] ?? "";
  if (code === "5028" || /deprecated|retired/i.test(message)) {
    const on = RETIRED_ON.exec(message)?.[1];
    return { failed: `Cloudflare retired ${model}${on ? ` on ${on}` : ""} (5028)`, busy: false };
  }
  if (code === "5007" || /no such model/i.test(message)) return { failed: `Cloudflare has no model ${model} (${code || "5007"})`, busy: false };
  if (code === "3040" || /capacity|rate.?limit|too many requests/i.test(message)) return { failed: `${model} on Workers AI is at capacity${code ? ` (${code})` : ""}`, busy: true };
  return { failed: `${model} on Workers AI failed${code ? ` (${code})` : ""}`, busy: false };
}

export function chatFailed(failures: readonly ChatFailure[]): Refusal {
  const said = failures.map((failure) => failure.failed).join("; ");
  if (failures.length > 0 && failures.every((failure) => failure.busy)) return { status: 503, code: "busy", message: `The free models are busy: ${said}.` };
  return { status: 502, code: "upstream_failed", message: failures.length ? `The free models did not answer: ${said}.` : "The free models did not answer." };
}

export type CatalogEntry = { name: string; properties?: Array<{ property_id: string; value: unknown }> };
export type ModelCatalog = { models(params?: { page?: number; per_page?: number }): Promise<CatalogEntry[]> };
export type CatalogStatus = { model: string; listed: boolean | null; retiresOn: string | null };

const CATALOG_PAGE = 100;
const CATALOG_PAGES = 10;

export async function catalogStatuses(catalog: ModelCatalog, models: readonly string[]): Promise<CatalogStatus[]> {
  const unique = [...new Set(models.filter(Boolean))];
  if (!unique.length) return [];
  const found = new Map<string, CatalogStatus>();
  try {
    for (let page = 1; page <= CATALOG_PAGES; page++) {
      const entries = await catalog.models({ page, per_page: CATALOG_PAGE });
      for (const entry of entries) {
        if (!unique.includes(entry.name) || found.has(entry.name)) continue;
        const retires = entry.properties?.find((property) => property.property_id === "planned_deprecation_date")?.value;
        found.set(entry.name, { model: entry.name, listed: true, retiresOn: typeof retires === "string" && retires ? retires : null });
      }
      if (found.size === unique.length) break;
      if (entries.length < CATALOG_PAGE) {
        return unique.map((model) => found.get(model) ?? { model, listed: false, retiresOn: null });
      }
    }
    return unique.map((model) => found.get(model) ?? { model, listed: null, retiresOn: null });
  } catch (error) {
    console.error(`laterdog computers: reading the Workers AI catalog failed: ${error instanceof Error ? error.message : String(error)}`);
    return unique.map((model) => ({ model, listed: null, retiresOn: null }));
  }
}

export async function catalogStatus(catalog: ModelCatalog, model: string): Promise<CatalogStatus> {
  const [status] = await catalogStatuses(catalog, [model]);
  return status ?? { model, listed: null, retiresOn: null };
}
