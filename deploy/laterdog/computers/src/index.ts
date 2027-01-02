import { signDesktopToken, verifyDesktopToken } from "./desktop-token";

import { WorkerEntrypoint } from "cloudflare:workers";
import { BROWSER_ORIGIN, type Refusal, bearerToken, refuseApiRequest, sha256Hex } from "./auth";
import type { DogComputer, Result } from "./computer";
import { TooLarge, apiError, json, readLimited } from "./http";
import { AI_DEFAULT_MODEL, WORKERS_MAX_OUTPUT_TOKENS, NO_USAGE, AI_MAX_BODY_BYTES, AI_MAX_PROMPT_TOKENS, AI_TOKENS_PER_DAY, AI_TRIAL_TOKENS_PER_DAY, AI_WORKERS_MODEL, GROK_TOKENS_PER_DAY, WORKERS_CHOICES, choosesWorkersModel, workersModelFor, catalogStatuses, chatFailed, chatRequest, grokRequest, openAiStream, plainErrors, providerFailure, streamedUsage, usableStream, usageOf, workersFailure, workersInput, type ChatFailure, type ChatRequest, type ModelCatalog, type TokenUsage } from "./ai";
import { RETIRED_FREE_MODELS, STANDING_FREE_MODEL } from "../../../../shared/free-models";
import { AI_BUDGET, GROK_BUDGET, type Reservation, type TokenBudget, chatEstimate, jointReservation, reserveTokens } from "./usage-reserve";
import { DECIDE_MAX_IMAGE_BODY_BYTES, DECIDE_MODELS, DECISIONS_PER_DAY, DECISIONS_TOTAL_PER_DAY, SCREEN_CHECKS_PER_DAY, SCREEN_CHECKS_TOTAL_PER_DAY, TOOL_DECISIONS_PER_DAY, TOOL_DECISIONS_TOTAL_PER_DAY, type Decision, type UsageKind, VOICE_CHARS_TOTAL_PER_DAY, clefInput, clefModelId, decisionFrom, toolDecisionFrom } from "./decide";
import { COMPLETE_DEFAULT_MODEL, COMPLETE_MAX_BODY_BYTES, COMPLETIONS_PER_DAY, COMPLETIONS_TOTAL_PER_DAY, completeInput, completeRequest, completionFrom } from "./complete";
import { FILE_MAX_BYTES, JSON_MAX_BYTES, parseCreate, parseExec, parseIdempotencyKey, parsePath, parseRename } from "./inputs";
import { type McpBackend, handleMcp } from "./mcp";
import { parseEnvironmentRequest, plannerName, repositoryField } from "./environments";
import type { ComputerRegistry } from "./registry";
import { type ComputerOp, type PoolOp, type TaskLineOp, type TrialOp, route } from "./routes";
import type { PoolLine } from "./pool-line";
import { parseEngineSpec } from "./pool-policy";
import { BOX_DOGS_PER_BOX, boxRequest, boxRoute } from "./box-routes";
import { artifactsRequest, artifactsRoute } from "./artifacts-routes";
import { knownHomeKeys } from "./home-keys";
import { runRetireDaily } from "./retire-daily";
import type { TaskLine } from "./task-line";
import { machinesMax, parseSettings, parseTicketRequest, parseWaitSeconds } from "./task-line-policy";
import { LINE_HEADER, chooseLine } from "./task-lines";
import {
  DAY,
  TRIAL_CLAIM,
  TRIAL_FORM_MAX_BYTES,
  TRIAL_TOKEN,
  TURNSTILE_TOKEN_MAX_CHARS,
  type TrialRecord,
  allowedCountry,
  networkDigest,
  networkOf,
  parseTrialForm,
  trialListing,
  trialOffer,
  trialPolicy,
  trialView,
  verifyTurnstile,
} from "./trial";
import { trialPage, trialPageHeaders } from "./trial-page";
import { type Grant, type PlanRow, planPolicy, trials } from "./trial-registry";
import { cancelSubscription, createPlanLink, datedEnd, deletePlanLink, findPurchase, paidThrough, planStatus, type SquareSubscription, squareConfigured, subscription } from "./square";
import { messagePage, newNonce } from "./viewer";
import { AURA_FORMAT, ELEVENLABS_ENGINE, type ElevenLabsVoice, type SpeechRequest, VOICE_CHARS_PER_DAY, VOICE_MODEL, audioBytes, auraSpeaker, elevenLabsBudget, elevenLabsFor, elevenLabsRequest, elevenLabsVoice, includedVoices, speechRequest, voiceInput } from "./voice";
import { SCRIBE_URL, TRANSCRIBE_MAX_BYTES, TRANSCRIBE_MODEL, TRANSCRIBE_SECONDS_PER_DAY, TRANSCRIBE_SECONDS_TOTAL_PER_DAY, type Transcript, type TranscriptionRequest, scribeForm, scribeKey, scribeTimeout, scribeTranscript, takesGateway, transcribeInput, transcribeModel, transcriptFrom, transcriptionRequest } from "./transcribe";
import { type GatewayMetadata, gatewayId, gatewayMetadata, gatewayOptions, sessionAffinity, withMetadata } from "./gateway";
import { type MessagesRequest, anthropicBudget, anthropicFirst, anthropicGatewayRequest, anthropicModel, chatCompletion, chatCompletionStream, messagesRequest } from "./anthropic";
import { type Audio, SpeechCache, type SpeechKey, edgeSpeechStore } from "./speech-cache";
import { type ChatSource, PROVIDERS, type Provider, type Spend, allowanceTokens, callSpend, chatSpend, dictationSpend, voiceSpend } from "./usage-cost";
import type { Tier } from "./gateway";
import { ownerKey } from "./owner";
import { placedObject } from "../../../../shared/placement";
import { includesAi, OWN_KEY_REQUIRED } from "./own-key";

export { DogComputer } from "./computer";
export { ComputerRegistry } from "./registry";
export { TrialRegistry } from "./trial-registry";
export { TaskLine } from "./task-line";
export { PoolHost } from "./pool-host";
export { PoolLine } from "./pool-line";
export { PersonalBox } from "./box";

declare global {
  interface Env {
    COMPUTERS_KEY_SHA256?: string;
    DESKTOP_SIGNING_KEY?: string;
    TURNSTILE_SECRET_KEY?: string;
    TRIAL_NETWORK_KEY?: string;
    AI_GATEWAY_ID?: string;
    ELEVENLABS_API_KEY?: string;
    ELEVENLABS_MODE?: string;
    ELEVENLABS_CHARS_PER_DAY?: string;
    ELEVENLABS_PLAN_CHARS_PER_DAY?: string;
    TRANSCRIBE_AI_MODEL?: string;
    TRANSCRIBE_ENGINE?: string;
    SQUARE_ACCESS_TOKEN?: string;
    SQUARE_ENVIRONMENT?: string;
    XAI_API_KEY?: string;
    TRIAL_AI_MODEL?: string;
    TRIAL_AI_WORKERS_MODEL?: string;
    TRIAL_AI_ANTHROPIC_MODEL?: string;
    ANTHROPIC_FIRST?: string;
    AI_FOR_FREE_KEYS?: string;
    TYPING_AI_MODEL?: string;
    OWNER_KEY_SHA256S?: string;
    POOL_IDLE_SECONDS?: string;
    POOL_BUDGET_PERCENT?: string;
    POOL_CUT_SECONDS?: string;
    BOX_DOGS_PER_BOX?: string;
    DESKTOP_TREE?: string;
  }
}

type Caller = { registry: DurableObjectStub<ComputerRegistry>; trial?: TrialRecord; keySha256?: string; fullAllowance?: boolean; home?: boolean; operator?: boolean };

const trialLimited = (caller: Caller): boolean => Boolean(caller.trial && !caller.fullAllowance);

type Identified = { ok: true; caller: Caller } | { ok: false; response: Response };

type Via = "public" | "binding";

const CHALLENGE = { "www-authenticate": 'Bearer realm="laterdog-computers"' };
const TRIALS_OFF: Refusal = { status: 503, code: "trials_off", message: "Free trials are switched off on this service right now." };
const NO_COMPUTER: Refusal = { status: 404, code: "not_found", message: "No computer with that id." };
const NO_TRIAL: Refusal = { status: 401, code: "unauthorized", message: "This free trial has ended or has not started yet." };
const TOO_MANY: Refusal = { status: 429, code: "rate_limited", message: "Too many requests from this network. Wait a minute, then try again." };

type LimiterDown = "allow" | "refuse";

async function allowed(limiter: RateLimit | undefined, key: string, whenDown: LimiterDown = "allow"): Promise<boolean> {
  if (!limiter) return true;
  try {
    return (await limiter.limit({ key })).success;
  } catch {
    return whenDown === "allow";
  }
}

async function keyAllowed(env: Env, keySha256: string, whenDown: LimiterDown = "allow"): Promise<boolean> {
  if (await allowed(env.INCLUDED_LIMIT, keySha256, whenDown)) return true;
  return await ownerKey(env, keySha256, (key) => trials(env).tierFor(key)) && await allowed(env.OWNER_LIMIT, keySha256, whenDown);
}

const networkKey = (request: Request) => networkOf(request.headers.get("cf-connecting-ip")) ?? "unknown";

function computer(env: Env, id: string): DurableObjectStub<DogComputer> {
  return placedObject(env.COMPUTER, id);
}

function registry(env: Env, name = "registry"): DurableObjectStub<ComputerRegistry> {
  return placedObject(env.REGISTRY, name);
}

function answer<T>(result: Result<T>, render: (value: T) => Response): Response {
  return result.ok ? render(result.value) : apiError(result.refusal);
}

function countryOf(request: Request): string | undefined {
  const country = (request.cf as { country?: unknown } | undefined)?.country;
  return typeof country === "string" ? country : undefined;
}

async function identify(request: Request, env: Env, via: Via, settlePending = false): Promise<Identified> {
  if (via === "binding") {
    if (request.headers.has("origin")) return { ok: false, response: apiError(BROWSER_ORIGIN) };
    return { ok: true, caller: { registry: registry(env) } };
  }
  const token = bearerToken(request.headers.get("authorization"));
  if (token !== null && TRIAL_TOKEN.test(token) && !request.headers.has("origin")) {
    const keySha256 = await sha256Hex(token);
    if (!homeKeys.known(keySha256) && !(await allowed(env.TRIAL_API_LIMIT, networkKey(request)))) return { ok: false, response: apiError(TOO_MANY) };
    if (settlePending && squareConfigured(env)) {
      const plan = await trials(env).planFor(keySha256);
      if (plan) await (plan.status === "pending" ? settlePlan(env, plan) : noteRenewal(env, plan)).catch((error) => {
        console.error(`laterdog computers: plan check failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
    const holder = await trials(env).holder(keySha256);
    if (!holder) return { ok: false, response: apiError(NO_TRIAL, CHALLENGE) };
    const { trial, fullAllowance, home } = holder;
    homeKeys.note(keySha256, Boolean(home));
    return { ok: true, caller: { registry: registry(env, trialListing(trial.id)), trial, keySha256, ...(fullAllowance ? { fullAllowance } : {}), ...(home ? { home } : {}) } };
  }
  const refusal = await refuseApiRequest(request.headers, env.COMPUTERS_KEY_SHA256);
  if (refusal) return { ok: false, response: apiError(refusal, refusal.status === 401 ? CHALLENGE : {}) };
  return { ok: true, caller: { registry: registry(env), operator: true } };
}

const homeKeys = knownHomeKeys();

type Body = { ok: true; value: unknown } | { ok: false; response: Response };

async function readJson(request: Request): Promise<Body> {
  let bytes: Uint8Array;
  try {
    bytes = await readLimited(request.body, JSON_MAX_BYTES);
  } catch (error) {
    if (error instanceof TooLarge) return { ok: false, response: apiError({ status: 413, code: "too_large", message: error.message }) };
    throw error;
  }
  if (bytes.byteLength === 0) return { ok: true, value: undefined };
  try {
    return { ok: true, value: JSON.parse(new TextDecoder().decode(bytes)) };
  } catch {
    return { ok: false, response: apiError({ status: 400, code: "invalid_json", message: "The body is not valid JSON." }) };
  }
}

const NO_ENVIRONMENTS: Refusal = { status: 403, code: "environments_not_in_trial", message: "Saved repository environments come with later.dog Cloud, not the free trial." };

const registryName = (caller: Caller) => (caller.trial ? trialListing(caller.trial.id) : "registry");

async function environmentsRequest(op: "list" | "prepare", request: Request, env: Env, caller: Caller): Promise<Response> {
  if (trialLimited(caller)) return apiError(NO_ENVIRONMENTS);
  if (op === "list") return json({ environments: await caller.registry.environments() });
  const body = await readJson(request);
  if (!body.ok) return body.response;
  const input = parseEnvironmentRequest(body.value);
  if (!input.ok) return apiError(input.refusal);
  const name = registryName(caller);
  const planner = placedObject(env.COMPUTER, plannerName(name));
  return answer(await planner.prepareEnvironment({ ...input.value, registry: name }), (value) => json({ environment: value }, 202));
}

const NO_TASK_LINE: Refusal = { status: 403, code: "task_line_not_in_trial", message: "Task machines come with later.dog Cloud, not the free trial." };
const NO_TICKET: Refusal = { status: 404, code: "not_found", message: "No ticket with that id." };

function taskLine(env: Env, home: string): DurableObjectStub<TaskLine> {
  return placedObject(env.TASK_LINE, `task-line:${home}`);
}

async function taskLineRequest(op: TaskLineOp, id: string | undefined, request: Request, env: Env, url: URL, caller: Caller): Promise<Response> {
  if (trialLimited(caller)) return apiError(NO_TASK_LINE);
  const chosen = chooseLine(registryName(caller), request.headers.get(LINE_HEADER));
  if (!chosen.ok) return apiError(chosen.refusal);
  const home = chosen.home;
  const line = taskLine(env, home);
  switch (op) {
    case "line":
      return json({ line: await line.line(home) });
    case "settings":
      return json({ settings: await line.currentSettings(home), max: machinesMax(env) });
    case "save_settings": {
      const body = await readJson(request);
      if (!body.ok) return body.response;
      const parsed = parseSettings(body.value, await line.currentSettings(home), machinesMax(env));
      if (!parsed.ok) return apiError(parsed.refusal);
      return json({ line: await line.configure(home, parsed.value) });
    }
    case "take": {
      const body = await readJson(request);
      if (!body.ok) return body.response;
      const parsed = parseTicketRequest(body.value);
      if (!parsed.ok) return apiError(parsed.refusal);
      const taken = await line.take(home, parsed.value);
      return json({ ticket: taken.ticket }, taken.replayed ? 200 : 201, taken.replayed ? { "idempotent-replayed": "true" } : {});
    }
    case "ticket": {
      const ticket = await line.ticket(id!, parseWaitSeconds(url.searchParams.get("wait")));
      return ticket ? json({ ticket }) : apiError(NO_TICKET);
    }
    case "drop": {
      const ticket = await line.drop(id!);
      return ticket ? json({ ticket }) : apiError(NO_TICKET);
    }
  }
}

const NO_POOL: Refusal = { status: 403, code: "pool_not_in_trial", message: "Warm engines come with later.dog Cloud, not the free trial." };
const NOT_WARM: Refusal = { status: 404, code: "not_warm", message: "No warm engine for that chat; open it first." };

function poolLine(env: Env, home: string): DurableObjectStub<PoolLine> {
  return placedObject(env.POOL_LINE, `pool-line:${home}`);
}

async function poolRequest(op: PoolOp, chat: string | undefined, request: Request, env: Env, caller: Caller): Promise<Response> {
  if (trialLimited(caller)) return apiError(NO_POOL);
  const home = registryName(caller);
  const line = poolLine(env, home);
  switch (op) {
    case "view":
      return json({ pool: await line.view(home, new URL(request.url).searchParams.get("detail") === "1") });
    case "start":
      return json({ pool: await line.start(home) });
    case "stop":
      return json({ pool: await line.stop(home) });
    case "open": {
      const body = await readJson(request);
      if (!body.ok) return body.response;
      const spec = parseEngineSpec(body.value);
      if (!spec.ok) return apiError(spec.refusal);
      const opened = await line.open(home, spec.value, (body.value as { wait?: unknown }).wait !== false);
      if (!opened.value) return apiError(opened.refusal!);
      return json(opened.value, opened.value.state === "warm" ? 200 : opened.value.state === "cold" ? 201 : 202);
    }
    case "close":
      return (await line.close(chat!)) ? json({ closed: chat }) : apiError(NOT_WARM);
    case "stream": {
      if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") return new Response("Expected a WebSocket upgrade.", { status: 426, headers: { upgrade: "websocket" } });
      const found = await line.hostFor(chat!);
      if (!found) return apiError(NOT_WARM);
      const url = new URL("https://pool/stream");
      url.searchParams.set("chat", chat!);
      const from = new URL(request.url).searchParams.get("from");
      if (from !== null && /^\d{1,20}$/.test(from)) url.searchParams.set("from", from);
      return placedObject(env.POOL_HOST, found.name).fetch(new Request(url, { headers: request.headers }));
    }
  }
}

async function listComputers(caller: Caller): Promise<Response> {
  return json({ computers: await caller.registry.list() });
}

async function createComputer(request: Request, env: Env, caller: Caller): Promise<Response> {
  const limited = trialLimited(caller);
  if (limited && !trialPolicy(env).enabled) return apiError(TRIALS_OFF);
  const key = parseIdempotencyKey(request.headers.get("idempotency-key"));
  if (!key.ok) return apiError(key.refusal);
  const body = await readJson(request);
  if (!body.ok) return body.response;
  const input = parseCreate(body.value);
  if (!input.ok) return apiError(input.refusal);
  const repository = repositoryField(body.value);
  if (!repository.ok) return apiError(repository.refusal);
  if (limited && input.value.size !== "standard") {
    return apiError({ status: 403, code: "trial_size", message: "A free trial computer is the standard size." });
  }
  const reservation = await caller.registry.reserve({
    ...input.value,
    ...(key.value === undefined ? {} : { idempotencyKey: key.value }),
    ...(limited ? { max: 1 } : {}),
  });
  if (!reservation.ok) {
    if (limited && reservation.refusal.code === "limit_reached") {
      return apiError({ status: 409, code: "trial_one_computer", message: "The free trial includes one cloud computer. later.dog Cloud gives every dog its own." });
    }
    return apiError(reservation.refusal);
  }
  const stub = computer(env, reservation.id);
  let result: Result<unknown>;
  try {
    result = await stub.init({
      id: reservation.id,
      name: reservation.name,
      size: reservation.size,
      ...(caller.trial ? { registry: trialListing(caller.trial.id), trial: caller.trial.id } : {}),
      ...(caller.fullAllowance ? { fullAllowance: true } : {}),
      ...(repository.value === undefined || limited ? {} : { repository: repository.value }),
    });
  } catch (error) {
    result = { ok: false, refusal: { status: 502, code: "start_failed", message: error instanceof Error ? error.message : String(error) } };
  }
  if (!result.ok) {
    if (!reservation.replayed) {
      await stub.remove().catch(() => undefined);
      await caller.registry.remove(reservation.id);
    }
    return apiError(result.refusal);
  }
  return json({ computer: result.value }, 201, reservation.replayed ? { "idempotent-replayed": "true" } : {});
}

async function computerRequest(op: ComputerOp, id: string, request: Request, env: Env, url: URL, caller: Caller): Promise<Response> {
  if (caller.trial && !(await caller.registry.has(id))) return apiError(NO_COMPUTER);
  const stub = computer(env, id);
  switch (op) {
    case "get":
      return answer(await stub.describe(), (value) => json({ computer: value }));
    case "rename": {
      const body = await readJson(request);
      if (!body.ok) return body.response;
      const input = parseRename(body.value);
      if (!input.ok) return apiError(input.refusal);
      if (input.value.size !== undefined && input.value.size !== "standard" && trialLimited(caller)) {
        return apiError({ status: 403, code: "trial_size", message: "A free trial computer is the standard size." });
      }
      return answer(await stub.change(input.value), (value) => json({ computer: value }));
    }
    case "delete": {
      const result = await stub.remove();
      const listed = await caller.registry.remove(id);
      if (!result.ok && !(result.refusal.status === 404 && listed)) return apiError(result.refusal);
      return json({ deleted: true });
    }
    case "wake": {
      if (trialLimited(caller) && !trialPolicy(env).enabled) return apiError(TRIALS_OFF);
      const body = await readJson(request);
      if (!body.ok) return body.response;
      const repository = repositoryField(body.value);
      if (!repository.ok) return apiError(repository.refusal);
      const input = { fullAllowance: Boolean(caller.fullAllowance), ...(repository.value === undefined || trialLimited(caller) ? {} : { repository: repository.value }) };
      return answer(await stub.wake(input), (value) => json({ computer: value }));
    }
    case "sleep":
      return answer(await stub.sleep("request"), (value) => json({ computer: value }));
    case "reset":
    case "update": {
      if (trialLimited(caller) && !trialPolicy(env).enabled) return apiError(TRIALS_OFF);
      const allowance = { fullAllowance: Boolean(caller.fullAllowance) };
      return answer(await (op === "reset" ? stub.reset(allowance) : stub.updateImage(allowance)), (value) => json({ computer: value }));
    }
    case "process":
      return stub.fetch(request);
    case "exec": {
      const body = await readJson(request);
      if (!body.ok) return body.response;
      const input = parseExec(body.value);
      if (!input.ok) return apiError(input.refusal);
      return answer(await stub.exec(input.value), (value) => json(value));
    }
    case "readFile": {
      const path = parsePath(url.searchParams.get("path"));
      if (!path.ok) return apiError(path.refusal);
      return answer(await stub.readFile(path.value), (bytes) => new Response(bytes, { headers: { "content-type": "application/octet-stream", "cache-control": "no-store" } }));
    }
    case "writeFile": {
      const path = parsePath(url.searchParams.get("path"));
      if (!path.ok) return apiError(path.refusal);
      const declared = Number(request.headers.get("content-length") ?? "0");
      const tooLarge = apiError({ status: 413, code: "too_large", message: `Files are limited to ${FILE_MAX_BYTES} bytes.` });
      if (declared > FILE_MAX_BYTES) return tooLarge;
      let bytes: Uint8Array;
      try {
        bytes = await readLimited(request.body, FILE_MAX_BYTES);
      } catch (error) {
        if (error instanceof TooLarge) return tooLarge;
        throw error;
      }
      return answer(await stub.writeFile(path.value, bytes), () => json({ ok: true }));
    }
    case "screenshot":
      return answer(await stub.screenshot(), (bytes) => new Response(bytes, { headers: { "content-type": "image/jpeg", "cache-control": "no-store" } }));
    case "desktop":
      return answer(await stub.desktopLink(url.origin), (value) => json(value));
  }
}

const HOME_KEY: Refusal = { status: 409, code: "home_grant", message: "This computer is part of your later.dog Cloud." };

async function trialRequest(op: TrialOp, env: Env, caller: Caller): Promise<Response> {
  const trial = caller.trial;
  if (!trial) return apiError({ status: 404, code: "no_trial", message: "This key is not a free trial key." });
  const plan = caller.keySha256 ? await trials(env).planFor(caller.keySha256) : null;
  if (op === "end") {
    if (caller.home) return apiError(HOME_KEY);
    if (plan && (plan.status === "active" || plan.status === "canceled")) {
      return apiError({ status: 409, code: "plan_active", message: "This computer is on later.dog Cloud. Cancel the plan to stop it." });
    }
    await trials(env).end(trial.id);
    return json({ ended: true });
  }
  for (const listed of await caller.registry.list()) await computer(env, listed.id).meter();
  const current = await trials(env).lookup(trial.id);
  if (!current) return apiError(NO_TRIAL, CHALLENGE);
  const tier = caller.keySha256 ? await trials(env).tierFor(caller.keySha256) : null;
  return json({ trial: trialView(current), ...includedField(env, tier), ...(squareConfigured(env) ? { planOffered: true } : {}), ...(plan ? { plan: planView(plan) } : {}) });
}

function includedServices(env: Env, tier: Tier | null): string[] {
  if (!env.AI) return [];
  return includesAi(env, tier) ? ["decisions", "voice", "ai"] : ["decisions"];
}

function includedField(env: Env, tier: Tier | null): { included?: string[]; ownKeyRequired?: true } {
  const included = includedServices(env, tier);
  return { ...(included.length ? { included } : {}), ...(includesAi(env, tier) ? {} : { ownKeyRequired: true }) };
}

function planView(plan: PlanRow) {
  return { status: plan.status, ...(plan.period_end ? { periodEnd: new Date(plan.period_end).toISOString() } : {}) };
}

const PLANS_CLOSED: Refusal = { status: 503, code: "plans_closed", message: "later.dog Cloud isn't open for sign-ups yet." };
const PLAN_PROCESSING: Refusal = { status: 409, code: "plan_processing", message: "Your payment went through and later.dog is setting your plan up. It shows here once Square confirms it." };
const PLAN_REFRESH_MS = 6 * 60 * 60 * 1000;
const PERIOD_CHECK_MS = 10 * 60 * 1000;
const PAID_UNLINKED_HOLD_MS = 24 * 60 * 60 * 1000;

function planKey(request: Request): string | null {
  if (request.headers.has("origin")) return null;
  const token = bearerToken(request.headers.get("authorization"));
  return token && TRIAL_TOKEN.test(token) ? token : null;
}

async function applySubscription(env: Env, plan: PlanRow, current: SquareSubscription, until: number): Promise<void> {
  const policy = planPolicy(env);
  await trials(env).applyPlan({
    keySha256: plan.key_sha256, customerId: plan.customer_id ?? current.customerId ?? "", subscriptionId: current.id,
    status: planStatus(current), periodEnd: until, limitMs: policy.limitMs, graceMs: policy.graceMs,
  });
}

async function settlePlan(env: Env, plan: PlanRow): Promise<{ plan: PlanRow; paidAt: number | null }> {
  const registry = trials(env);
  const now = Date.now();
  const linked = plan.status === "pending" ? null : plan.subscription_id;
  const purchase = linked
    ? { sub: await subscription(env, linked), paidAt: null }
    : await findPurchase(env, await registry.checkoutsFor(plan.key_sha256), await registry.claimedByOthers(plan.key_sha256), now);
  if (!purchase.sub && !linked) {
    if (purchase.paidAt !== null) console.warn(`laterdog computers: paid plan order ${plan.order_id} has no subscription yet`);
    return { plan, paidAt: purchase.paidAt };
  }
  const until = purchase.sub ? paidThrough(purchase.sub, now) : null;
  if (purchase.sub && until !== null) {
    await applySubscription(env, plan, purchase.sub, until);
  } else if (plan.status === "active" || plan.status === "canceled") {
    const lapsed = plan.period_end === null || now >= plan.period_end + planPolicy(env).graceMs;
    await (lapsed ? registry.markPlan(plan.key_sha256, "ended") : registry.checkedPlan(plan.key_sha256));
  }
  return { plan: (await registry.planFor(plan.key_sha256)) ?? plan, paidAt: purchase.paidAt };
}

async function noteRenewal(env: Env, plan: PlanRow): Promise<void> {
  const now = Date.now();
  if (!plan.subscription_id || plan.status === "ended" || plan.period_end === null || now < plan.period_end || now - (plan.checked_at ?? 0) < PERIOD_CHECK_MS) return;
  const current = await subscription(env, plan.subscription_id);
  if (current && paidThrough(current, now) !== null && datedEnd(current) > now) await applySubscription(env, plan, current, datedEnd(current));
  else await trials(env).checkedPlan(plan.key_sha256);
}

async function planRequest(op: "status" | "checkout" | "cancel", request: Request, env: Env, url: URL): Promise<Response> {
  const token = planKey(request);
  if (!token) return apiError(request.headers.has("origin") ? BROWSER_ORIGIN : NO_TRIAL, CHALLENGE);
  if (!(await allowed(env.TRIAL_API_LIMIT, networkKey(request)))) return apiError(TOO_MANY);
  const keySha256 = await sha256Hex(token);
  const registry = trials(env);
  let plan = await registry.planFor(keySha256);
  if (op === "status") {
    if (plan && squareConfigured(env) && (plan.status === "pending" || !plan.checked_at || Date.now() - plan.checked_at > PLAN_REFRESH_MS)) {
      const stale = plan;
      plan = await settlePlan(env, stale).then((settled) => settled.plan, (error) => {
        console.error(`laterdog computers: plan check failed: ${error instanceof Error ? error.message : String(error)}`);
        return stale;
      });
    }
    return json({ plan: plan ? planView(plan) : { status: "none" } });
  }
  if (!squareConfigured(env)) return apiError(PLANS_CLOSED);
  if (op === "checkout") {
    if (plan && (plan.status === "active" || (plan.status === "canceled" && (await planActive(env, keySha256))))) return json({ plan: planView(plan) });
    if (plan?.status === "ended" && plan.subscription_id) {
      const revived = await settlePlan(env, plan);
      if (revived.plan.status === "active" || revived.plan.status === "canceled") return json({ plan: planView(revived.plan) });
    }
    if (plan?.status === "pending") {
      const settled = await settlePlan(env, plan);
      if (settled.plan.status === "active" || settled.plan.status === "canceled") return json({ plan: planView(settled.plan) });
      if (settled.plan.status === "pending") {
        if (settled.paidAt !== null) {
          if (Date.now() - settled.paidAt < PAID_UNLINKED_HOLD_MS) return apiError(PLAN_PROCESSING);
          console.warn(`laterdog computers: a payment for order ${plan.order_id} never became a plan; selling again, so check Square for a refund`);
        }
        await deletePlanLink(env, plan.link_id).catch((error) => {
          console.warn(`laterdog computers: old checkout link stayed open: ${error instanceof Error ? error.message : String(error)}`);
        });
      }
    }
    const ref = newPlanRef();
    const link = await createPlanLink(env, { idempotencyKey: ref, redirectUrl: `${url.origin}/plan/done?ref=${ref}` });
    await registry.planPending({ keySha256, ref, linkId: link.id, orderId: link.orderId });
    return json({ url: link.url }, 201);
  }
  if (!plan?.subscription_id || plan.status !== "active") return apiError({ status: 404, code: "no_plan", message: "There is no later.dog Cloud plan to cancel." });
  const canceled = await cancelSubscription(env, plan.subscription_id);
  const until = canceled ? paidThrough(canceled, Date.now()) : null;
  if (canceled && until !== null && plan.customer_id) {
    const policy = planPolicy(env);
    await registry.applyPlan({ keySha256, customerId: plan.customer_id, subscriptionId: canceled.id, status: "canceled", periodEnd: until, limitMs: policy.limitMs, graceMs: policy.graceMs });
  } else {
    await registry.markPlan(keySha256, "canceled");
  }
  return json({ plan: planView((await registry.planFor(keySha256)) ?? plan) });
}

function htmlPage(status: number, title: string, message: string, options: { openApp?: { href: string; label: string }; reloadMs?: number } = {}): Response {
  const nonce = newNonce();
  return new Response(messagePage({ title, message, nonce, ...options }), { status, headers: trialPageHeaders(nonce) });
}

function newPlanRef(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function planDonePage(env: Env, url: URL): Promise<Response> {
  const page = htmlPage;
  const ref = url.searchParams.get("ref") ?? "";
  const plan = /^[a-f0-9]{32}$/.test(ref) ? await trials(env).planByRef(ref) : null;
  if (!plan) return page(404, "We couldn't find that checkout", "Start again from later.dog.");
  await trials(env).noteReturned(ref);
  const settled = squareConfigured(env) ? await settlePlan(env, plan).then((result) => result.plan, () => plan) : plan;
  if (settled.status === "active" || settled.status === "canceled") {
    return page(200, "You're on later.dog Cloud", "Your cloud computer and included features are ready. later.dog picks this up by itself.", { openApp: { href: "laterdog://plan", label: "Open later.dog" } });
  }
  return page(202, "Almost there", "Square hasn't confirmed the payment yet. Refresh this page in a moment.", { reloadMs: 4_000 });
}

const CHECK_NEEDED: Refusal = { status: 403, code: "check_needed", message: "Start the free trial from the page later.dog opens, which runs a quick browser check." };

async function startTrialFromApp(request: Request, env: Env): Promise<Response> {
  if (request.headers.has("origin")) return apiError(BROWSER_ORIGIN);
  const policy = trialPolicy(env);
  if (!policy.enabled) return apiError({ status: 503, code: "trials_off", message: "Free trials are switched off on this service right now." });
  if (!allowedCountry(policy, countryOf(request))) return apiError({ status: 403, code: "trials_not_here", message: "Free trials are not offered in your country yet." });
  const network = networkOf(request.headers.get("cf-connecting-ip") ?? undefined);
  if (!network) return apiError({ status: 400, code: "no_network", message: "Your network could not be identified." });
  if (!(await allowed(env.TRIAL_FORM_LIMIT, network, "refuse"))) return apiError(TOO_MANY);
  const body = await readJson(request);
  if (!body.ok) return body.response;
  const fields = (body.value ?? {}) as { claim?: unknown; turnstile?: unknown };
  const claim = fields.claim;
  if (typeof claim !== "string" || !TRIAL_CLAIM.test(claim)) return apiError({ status: 400, code: "invalid_claim", message: "Send { \"claim\": \"<64-character claim>\" }." });
  const token = fields.turnstile;
  if (typeof token !== "string" || token.length === 0 || token.length > TURNSTILE_TOKEN_MAX_CHARS) return apiError(CHECK_NEEDED);
  const ip = request.headers.get("cf-connecting-ip") ?? undefined;
  const verdict = await verifyTurnstile({ secret: env.TURNSTILE_SECRET_KEY?.trim() ?? "", token, ...(ip === undefined ? {} : { ip }), hostname: new URL(request.url).hostname, cdata: claim });
  if (verdict === "unavailable") return apiError({ status: 502, code: "check_unavailable", message: "The browser check could not be confirmed. Try again in a minute." });
  if (verdict === "failed") return apiError({ status: 403, code: "check_failed", message: "The browser check did not pass. Start the free trial from the page later.dog opens." });
  const activation = await trials(env).activate({
    keySha256: claim,
    network: await networkDigest(env.TRIAL_NETWORK_KEY?.trim() ?? "", network),
    limitMs: policy.limitMs,
    windowMs: policy.windowMs,
    perDay: policy.perDay,
    perNetwork: policy.perNetwork,
  });
  if (!activation.ok) return apiError(activation.refusal);
  return json({ trial: trialView(activation.trial), ...includedField(env, await trials(env).tierFor(claim)) }, activation.replayed ? 200 : 201);
}

export const HOME_GRANT_DAYS = 90;

async function grantHome(request: Request, env: Env): Promise<Response> {
  const body = await readJson(request);
  if (!body.ok) return body.response;
  const fields = body.value as { claim?: unknown; owner?: unknown } | undefined;
  const claim = fields?.claim;
  if (typeof claim !== "string" || !TRIAL_CLAIM.test(claim)) {
    return apiError({ status: 400, code: "invalid_claim", message: "Send { \"claim\": \"<the home key's 64-character SHA-256>\" }." });
  }
  const owner = fields?.owner === true;
  const granted = await trials(env).grantHome({ keySha256: claim, limitMs: planPolicy(env).limitMs, windowMs: HOME_GRANT_DAYS * DAY, owner });
  if (!granted.ok) return apiError(granted.refusal);
  return json({ trial: trialView(granted.trial), home: true, ...(owner ? { owner: true } : {}) }, granted.replayed ? 200 : 201);
}

export const HOME_NAME = /^[a-z0-9][a-z0-9.-]{0,127}$/;

async function nameHome(request: Request, env: Env): Promise<Response> {
  const body = await readJson(request);
  if (!body.ok) return body.response;
  const fields = body.value as { claim?: unknown; name?: unknown } | undefined;
  if (typeof fields?.claim !== "string" || !TRIAL_CLAIM.test(fields.claim) || typeof fields.name !== "string" || !HOME_NAME.test(fields.name)) {
    return apiError({ status: 400, code: "invalid_name", message: "Send { \"claim\": \"<the home key's 64-character SHA-256>\", \"name\": \"<the home's address>\" }." });
  }
  return json({ named: await trials(env).nameHome(fields.claim, fields.name) });
}

async function grantTrial(request: Request, env: Env, caller: Caller): Promise<Response> {
  if (caller.trial) return apiError({ status: 403, code: "owner_only", message: "Only the owner's key can grant a free trial." });
  const body = await readJson(request);
  if (!body.ok) return body.response;
  const claim = (body.value as { claim?: unknown } | undefined)?.claim;
  if (typeof claim !== "string" || !TRIAL_CLAIM.test(claim)) {
    return apiError({ status: 400, code: "invalid_claim", message: "Send { \"claim\": \"<the trial link's 64-character claim>\" }." });
  }
  const policy = trialPolicy(env);
  const granted = await trials(env).grant({ keySha256: claim, limitMs: policy.limitMs, windowMs: policy.windowMs });
  if (!granted.ok) return apiError(granted.refusal);
  return json({ trial: trialView(granted.trial) }, granted.replayed ? 200 : 201);
}

async function trialPageRequest(request: Request, env: Env, url: URL): Promise<Response> {
  const nonce = newNonce();
  const page = (status: number, title: string, message: string, openApp?: { href: string; label: string }) =>
    new Response(messagePage({ title, message, nonce, ...(openApp ? { openApp } : {}) }), { status, headers: trialPageHeaders(nonce) });
  const policy = trialPolicy(env);
  if (!policy.enabled) return page(503, "Free trials are not available", "Free trials are switched off on this service right now.");
  const { minutes, days } = trialOffer(policy);
  const incomplete = () => page(400, "This link is not complete", "Start the free trial from later.dog, in a dog's Computer panel.");
  if (request.method === "GET") {
    const claim = url.searchParams.get("claim") ?? "";
    if (!TRIAL_CLAIM.test(claim)) return incomplete();
    return new Response(trialPage({ claim, siteKey: policy.siteKey, minutes, days, nonce }), { headers: trialPageHeaders(nonce) });
  }
  if (request.headers.get("origin") !== url.origin) return page(403, "This form came from another page", "Open the free trial link from later.dog again.");
  const type = (request.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  if (type !== "application/x-www-form-urlencoded") return page(415, "This form could not be read", "Open the free trial link from later.dog again.");
  let text: string;
  try {
    text = new TextDecoder().decode(await readLimited(request.body, TRIAL_FORM_MAX_BYTES));
  } catch (error) {
    if (error instanceof TooLarge) return page(413, "This form could not be read", "Open the free trial link from later.dog again.");
    throw error;
  }
  const form = parseTrialForm(text);
  if (!form.ok) {
    return form.problem === "claim" ? incomplete() : page(400, "The check did not finish", "Go back, wait for the check to pass, then press Start free trial.");
  }
  if (!allowedCountry(policy, countryOf(request))) return page(403, "Free trials are not offered here", "Free trials are not offered in your country yet.");
  const ip = request.headers.get("cf-connecting-ip") ?? undefined;
  const network = networkOf(ip);
  if (!network) return page(400, "Your network could not be identified", "Try again from another network.");
  if (!(await allowed(env.TRIAL_FORM_LIMIT, network, "refuse"))) return page(429, "Too many tries", "Wait a minute, then try again.");
  const verdict = await verifyTurnstile({
    secret: env.TURNSTILE_SECRET_KEY?.trim() ?? "",
    token: form.token,
    ...(ip === undefined ? {} : { ip }),
    hostname: url.hostname,
    cdata: form.claim,
  });
  if (verdict === "unavailable") return page(502, "The check could not be confirmed", "Try again in a minute.");
  if (verdict === "failed") return page(403, "The check did not pass", "Go back and try the check again.");
  const activation = await trials(env).activate({
    keySha256: form.claim,
    network: await networkDigest(env.TRIAL_NETWORK_KEY?.trim() ?? "", network),
    limitMs: policy.limitMs,
    windowMs: policy.windowMs,
    perDay: policy.perDay,
    perNetwork: policy.perNetwork,
  });
  if (!activation.ok) return page(activation.refusal.status, "The free trial could not start", activation.refusal.message);
  const message = activation.replayed
    ? `This free trial has ${trialView(activation.trial).minutesLeft} minutes left. later.dog is starting your cloud computer.`
    : `You have ${minutes} minutes of cloud computer time in the next ${days} days. later.dog is starting your cloud computer.`;
  return page(200, "Your free trial has started", message, { href: "laterdog://trial", label: "Open later.dog" });
}

const NO_ENDPOINT: Refusal = { status: 404, code: "not_found", message: "No such endpoint." };
const NOT_INCLUDED: Refusal = { status: 503, code: "not_included", message: "Included services are not set up on this service." };
const INCLUDED_FAILED: Refusal = { status: 502, code: "upstream_failed", message: "The service did not answer. Try again." };

function includedKey(request: Request): string | null {
  if (request.headers.has("origin")) return null;
  const token = request.headers.get("xi-api-key")?.trim() || bearerToken(request.headers.get("authorization"));
  return token && TRIAL_TOKEN.test(token) ? token : null;
}

async function readBody(request: Request, limit: number): Promise<{ ok: true; value: unknown } | { ok: false; response: Response }> {
  let bytes: Uint8Array;
  try {
    bytes = await readLimited(request.body, limit);
  } catch (error) {
    if (error instanceof TooLarge) return { ok: false, response: apiError({ status: 413, code: "too_large", message: error.message }) };
    throw error;
  }
  try {
    return { ok: true, value: JSON.parse(new TextDecoder().decode(bytes)) };
  } catch {
    return { ok: false, response: apiError({ status: 400, code: "invalid_json", message: "The body is not valid JSON." }) };
  }
}

async function readForm(request: Request, limit: number): Promise<{ ok: true; value: FormData } | { ok: false; response: Response }> {
  const type = request.headers.get("content-type") ?? "";
  if (!/^multipart\/form-data\s*;/i.test(type)) {
    await request.body?.cancel().catch(() => {});
    return { ok: false, response: apiError({ status: 415, code: "unsupported_media_type", message: "Send the audio as multipart/form-data." }) };
  }
  let bytes: Uint8Array;
  try {
    bytes = await readLimited(request.body, limit);
  } catch (error) {
    if (error instanceof TooLarge) return { ok: false, response: apiError({ status: 413, code: "too_large", message: error.message }) };
    throw error;
  }
  try {
    return { ok: true, value: await new Response(bytes, { headers: { "content-type": type } }).formData() };
  } catch {
    return { ok: false, response: apiError({ status: 400, code: "invalid_form", message: "The body is not a valid form." }) };
  }
}

async function decideRequest(request: Request, env: Env): Promise<Response> {
  if (request.headers.has("origin")) return apiError(BROWSER_ORIGIN);
  const token = includedKey(request);
  if (!token) return apiError(NO_TRIAL, CHALLENGE);
  const keySha256 = await sha256Hex(token);
  if (!(await keyAllowed(env, keySha256))) return apiError(TOO_MANY);
  const body = await readBody(request, DECIDE_MAX_IMAGE_BODY_BYTES);
  if (!body.ok) return body.response;
  const parsed = decisionFrom(body.value);
  if (!parsed.ok) return apiError(parsed.refusal);
  if (parsed.decision.images.length > 0 && !includesAi(env, await trials(env).tierFor(keySha256))) return apiError(OWN_KEY_REQUIRED);
  return await runDecision(env, keySha256, parsed.decision, ROOM_DECISIONS);
}

type DecisionBudget = { kind: UsageKind; perKey: number; total: number };

type Waiter = (work: Promise<unknown>) => void;

function spendRecorder(env: Env, keySha256: string, waitUntil: Waiter): (spend: Spend | null) => void {
  return (spend) => {
    if (!spend) return;
    waitUntil(Promise.resolve(trials(env).recordSpend({ keySha256, spend })).catch((error: unknown) => {
      console.error(`laterdog computers: recording spend failed: ${error instanceof Error ? error.message : String(error)}`);
    }));
  };
}

const ROOM_DECISIONS: DecisionBudget = { kind: "decisions", perKey: DECISIONS_PER_DAY, total: DECISIONS_TOTAL_PER_DAY };
const SCREEN_CHECKS: DecisionBudget = { kind: "screen_checks", perKey: SCREEN_CHECKS_PER_DAY, total: SCREEN_CHECKS_TOTAL_PER_DAY };
const TOOL_DECISIONS: DecisionBudget = { kind: "tool_decisions", perKey: TOOL_DECISIONS_PER_DAY, total: TOOL_DECISIONS_TOTAL_PER_DAY };

async function runDecision(env: Env, keySha256: string, decision: Decision, budget: DecisionBudget, exhausted?: Refusal): Promise<Response> {
  if (!env.AI) return apiError(NOT_INCLUDED);
  const allowance = await trials(env).allowUsage({ keySha256, amount: 1, ...budget, spend: callSpend("decisions") });
  if (!allowance.ok) {
    if (exhausted && allowance.refusal.status !== 401) return apiError(exhausted);
    return apiError(allowance.refusal, allowance.refusal.status === 401 ? CHALLENGE : {});
  }
  try {
    return json(await env.AI.run(clefModelId(decision), clefInput(decision), gatewayOptions(env, gatewayMetadata(keySha256, allowance.tier))));
  } catch (error) {
    console.error(`laterdog computers: decision failed: ${error instanceof Error ? error.message : String(error)}`);
    return apiError(INCLUDED_FAILED);
  }
}

const NEEDS_PLAN: Refusal = { status: 403, code: "decisions_need_plan", message: "Free-form decisions come with the later.dog Cloud plan." };
const SCREEN_CHECKS_USED: Refusal = { status: 429, code: "screen_checks_used", message: "Today's screen checks are used up, so there is no screen check. The screenshot is still returned." };

async function planActive(env: Env, keySha256: string): Promise<boolean> {
  const plan = await trials(env).planFor(keySha256);
  if (!plan || (plan.status !== "active" && plan.status !== "canceled") || plan.period_end === null) return false;
  return Date.now() < plan.period_end + planPolicy(env).graceMs;
}

function mcpBackend(request: Request, env: Env, caller: Caller, url: URL): McpBackend {
  const post = (value: unknown) => new Request(request.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(value) });
  const decide = async (input: unknown, keySha256: string, budget: DecisionBudget, exhausted?: Refusal) => {
    if (!(await keyAllowed(env, keySha256))) return apiError(TOO_MANY);
    const parsed = toolDecisionFrom(input);
    if (!parsed.ok) return apiError(parsed.refusal);
    return await runDecision(env, keySha256, parsed.decision, budget, exhausted);
  };
  return {
    screenChecks: Boolean(caller.trial && caller.keySha256),
    list: () => listComputers(caller),
    create: (input) => createComputer(post({ ...input, size: input.size ?? (caller.trial ? "standard" : "small") }), env, caller),
    computer: (op, id, input) => computerRequest(op, id, input === undefined ? new Request(request.url, { method: "POST" }) : post(input), env, url, caller),
    screenCheck: async (input) => (caller.keySha256 ? await decide(input, caller.keySha256, SCREEN_CHECKS, SCREEN_CHECKS_USED) : apiError(NEEDS_PLAN)),
    decide: async (input) => {
      if (!caller.keySha256 || !(await planActive(env, caller.keySha256))) return apiError(NEEDS_PLAN);
      return await decide(input, caller.keySha256, TOOL_DECISIONS);
    },
  };
}

async function mcpRequest(request: Request, env: Env, via: Via, url: URL): Promise<Response> {
  const identified = await identify(request, env, via);
  if (!identified.ok) return identified.response;
  return await handleMcp(request, { backend: mcpBackend(request, env, identified.caller, url) });
}

async function completeHandler(request: Request, env: Env): Promise<Response> {
  if (request.headers.has("origin")) return apiError(BROWSER_ORIGIN);
  const token = includedKey(request);
  if (!token) return apiError(NO_TRIAL, CHALLENGE);
  const keySha256 = await sha256Hex(token);
  if (!(await keyAllowed(env, keySha256))) return apiError(TOO_MANY);
  const body = await readBody(request, COMPLETE_MAX_BODY_BYTES);
  if (!body.ok) return body.response;
  const parsed = completeRequest(body.value);
  if (!parsed.ok) return apiError(parsed.refusal);
  if (!env.AI) return apiError(NOT_INCLUDED);
  const allowance = await trials(env).allowUsage({ keySha256, kind: "completions", amount: 1, perKey: COMPLETIONS_PER_DAY, total: COMPLETIONS_TOTAL_PER_DAY, spend: callSpend("typing") });
  if (!allowance.ok) return apiError(allowance.refusal, allowance.refusal.status === 401 ? CHALLENGE : {});
  try {
    const model = env.TYPING_AI_MODEL?.trim() || COMPLETE_DEFAULT_MODEL;
    const raw = await (env.AI.run as (model: string, input: Record<string, unknown>, options: unknown) => Promise<unknown>)(model, completeInput(parsed.request), gatewayOptions(env, gatewayMetadata(keySha256, allowance.tier)));
    const completion = completionFrom(parsed.request.prefix, raw);
    return completion === null ? apiError(INCLUDED_FAILED) : json({ completion, model });
  } catch (error) {
    console.error(`laterdog computers: completion failed: ${error instanceof Error ? error.message : String(error)}`);
    return apiError(INCLUDED_FAILED);
  }
}

async function voicesRequest(request: Request, env: Env): Promise<Response> {
  if (request.headers.has("origin")) return apiError(BROWSER_ORIGIN);
  const token = includedKey(request);
  if (!token) return apiError(NO_TRIAL, CHALLENGE);
  const tier = elevenLabsVoice(env) ? await trials(env).tierFor(await sha256Hex(token)) : null;
  return json({ voices: includedVoices(Boolean(elevenLabsFor(env, tier))) });
}

function audioResponse(audio: Audio, engine: "elevenlabs" | "aura", cached: boolean): Response {
  return new Response(audio, { headers: { "content-type": "audio/mpeg", "cache-control": "no-store", "x-speech-engine": engine, "x-speech-cache": cached ? "hit" : "miss" } });
}

async function elevenLabsSpeech(env: Env, voice: ElevenLabsVoice, request: SpeechRequest, keySha256: string, metadata: GatewayMetadata, cache: SpeechCache, record: (spend: Spend | null) => void): Promise<Response | null> {
  const key: SpeechKey = { engine: ELEVENLABS_ENGINE, voice: request.voiceId, format: request.outputFormat, text: request.text };
  const cached = await cache.find(key);
  if (cached) return audioResponse(cached, "elevenlabs", true);
  const held = await reserveTokens(trials(env), keySha256, elevenLabsBudget(voice), request.text.length);
  if (!held.ok) return null;
  const upstream = await env.AI.gateway(gatewayId(env)).run(withMetadata(elevenLabsRequest(request, voice.key), metadata)).catch((error: unknown) => {
    console.error(`laterdog computers: speech failed: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  });
  if (upstream?.ok && upstream.body) {
    const [toClient, toCache] = upstream.body.tee();
    cache.keep(key, toCache);
    record(voiceSpend("elevenlabs", request.text.length));
    return audioResponse(toClient, "elevenlabs", false);
  }
  if (upstream) console.error(`laterdog computers: speech failed: ElevenLabs answered ${upstream.status}`);
  await upstream?.body?.cancel().catch(() => {});
  await held.reservation.refund();
  return null;
}

async function auraSpeech(env: Env, request: SpeechRequest, metadata: GatewayMetadata, cache: SpeechCache, record: (spend: Spend | null) => void): Promise<Response> {
  const key: SpeechKey = { engine: VOICE_MODEL, voice: auraSpeaker(request), format: AURA_FORMAT, text: request.text };
  const cached = await cache.find(key);
  if (cached) return audioResponse(cached, "aura", true);
  const bytes = await audioBytes(await (env.AI.run as (model: string, input: Record<string, unknown>, options: unknown) => Promise<unknown>)(VOICE_MODEL, voiceInput(request), gatewayOptions(env, metadata)));
  if (!bytes || bytes.byteLength === 0) return apiError(INCLUDED_FAILED);
  cache.keep(key, bytes);
  record(voiceSpend("aura", request.text.length));
  return audioResponse(bytes, "aura", false);
}

async function speakRequest(request: Request, env: Env, url: URL, voiceId: string, waitUntil: (work: Promise<unknown>) => void): Promise<Response> {
  if (request.headers.has("origin")) return apiError(BROWSER_ORIGIN);
  const token = includedKey(request);
  if (!token) return apiError(NO_TRIAL, CHALLENGE);
  const keySha256 = await sha256Hex(token);
  if (!(await keyAllowed(env, keySha256, "refuse"))) return apiError(TOO_MANY);
  const body = await readBody(request, 32 * 1024);
  if (!body.ok) return body.response;
  const parsed = speechRequest(voiceId, url.searchParams, body.value);
  if (!parsed.ok) return apiError(parsed.refusal);
  if (!env.AI) return apiError(NOT_INCLUDED);
  const allowance = await trials(env).allowUsage({ keySha256, kind: "voice_chars", amount: parsed.request.text.length, perKey: VOICE_CHARS_PER_DAY, total: VOICE_CHARS_TOTAL_PER_DAY });
  if (!allowance.ok) return apiError(allowance.refusal, allowance.refusal.status === 401 ? CHALLENGE : {});
  const metadata = gatewayMetadata(keySha256, allowance.tier);
  const cache = new SpeechCache(edgeSpeechStore(), url.origin, waitUntil);
  const record = spendRecorder(env, keySha256, waitUntil);
  try {
    const voice = elevenLabsFor(env, allowance.tier);
    if (voice) {
      const spoken = await elevenLabsSpeech(env, voice, parsed.request, keySha256, metadata, cache, record);
      if (spoken) return spoken;
    }
    return await auraSpeech(env, parsed.request, metadata, cache, record);
  } catch (error) {
    console.error(`laterdog computers: speech failed: ${error instanceof Error ? error.message : String(error)}`);
    return apiError(INCLUDED_FAILED);
  }
}

async function scribeTranscribe(request: TranscriptionRequest, key: string): Promise<Transcript | null> {
  try {
    const response = await fetch(SCRIBE_URL, { method: "POST", headers: { "xi-api-key": key }, body: scribeForm(request), signal: AbortSignal.timeout(scribeTimeout(request)) });
    if (!response.ok) {
      console.error(`laterdog computers: Scribe failed: ElevenLabs answered ${response.status}`);
      await response.body?.cancel().catch(() => {});
      return null;
    }
    return scribeTranscript(await response.json());
  } catch (error) {
    console.error(`laterdog computers: Scribe failed: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

async function transcribeRequest(request: Request, env: Env, waitUntil: Waiter): Promise<Response> {
  if (request.headers.has("origin")) return apiError(BROWSER_ORIGIN);
  const token = includedKey(request);
  if (!token) return apiError(NO_TRIAL, CHALLENGE);
  const keySha256 = await sha256Hex(token);
  if (!(await keyAllowed(env, keySha256, "refuse"))) return apiError(TOO_MANY);
  const form = await readForm(request, TRANSCRIBE_MAX_BYTES + 64 * 1024);
  if (!form.ok) return form.response;
  const parsed = await transcriptionRequest(form.value);
  if (!parsed.ok) return apiError(parsed.refusal);
  if (!env.AI) return apiError(NOT_INCLUDED);
  const allowance = await trials(env).allowUsage({ keySha256, kind: "transcribe_seconds", amount: parsed.request.seconds, perKey: TRANSCRIBE_SECONDS_PER_DAY, total: TRANSCRIBE_SECONDS_TOTAL_PER_DAY });
  if (!allowance.ok) return apiError(allowance.refusal, allowance.refusal.status === 401 ? CHALLENGE : {});
  const record = spendRecorder(env, keySha256, waitUntil);
  const scribe = scribeKey(env);
  if (scribe) {
    const transcript = await scribeTranscribe(parsed.request, scribe);
    if (transcript) {
      record(dictationSpend("elevenlabs", parsed.request.seconds));
      return json(transcript, 200, { "x-transcribe-engine": "elevenlabs" });
    }
  }
  try {
    const model = transcribeModel(env);
    const run = env.AI.run.bind(env.AI) as (model: string, input: Record<string, unknown>, options?: unknown) => Promise<unknown>;
    const input = transcribeInput(parsed.request, model);
    const raw = takesGateway(model) ? await run(model, input, gatewayOptions(env, gatewayMetadata(keySha256, allowance.tier))) : await run(model, input);
    const transcript = transcriptFrom(raw);
    if (!transcript) return apiError(INCLUDED_FAILED);
    const engine = model === TRANSCRIBE_MODEL ? "nova-3" : "whisper";
    record(dictationSpend(engine, parsed.request.seconds));
    return json(transcript, 200, { "x-transcribe-engine": engine });
  } catch (error) {
    console.error(`laterdog computers: transcription failed: ${error instanceof Error ? error.message : String(error)}`);
    return apiError(INCLUDED_FAILED);
  }
}

type ChatAnswer = { stream: ReadableStream<Uint8Array> } | { answer: Record<string, unknown> };
type ChatResult = ChatAnswer | ChatFailure;

const isAnswer = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value) && !(value instanceof ReadableStream);

async function grokAnswer(env: Env, request: ChatRequest, key: string, metadata: GatewayMetadata, maxOutput?: number): Promise<ChatResult> {
  try {
    const upstream = await env.AI.gateway(gatewayId(env)).run(withMetadata(grokRequest(request, key, maxOutput), metadata));
    if (upstream.ok && upstream.body) {
      if (request.stream) {
        const stream = await usableStream(plainErrors(upstream.body));
        if (stream) return { stream };
        console.error("laterdog computers: chat stream opened with an error");
        return { failed: "Grok answered with an error", busy: true };
      }
      const answer = (await upstream.json()) as Record<string, unknown>;
      if (answer.error === undefined) return { answer };
      const detail = JSON.stringify(answer.error).slice(0, 500);
      console.error(`laterdog computers: chat answered an error: ${detail}`);
      return { failed: "Grok answered with an error", busy: /capacity|overloaded|rate.?limit/i.test(detail) };
    }
    const detail = (await upstream.text().catch(() => "")).slice(0, 500);
    console.error(`laterdog computers: chat answered ${upstream.status}: ${detail}`);
    return providerFailure("Grok", upstream.status);
  } catch (error) {
    console.error(`laterdog computers: chat failed: ${error instanceof Error ? error.message : String(error)}`);
    return { failed: "Grok could not be reached", busy: false };
  }
}

async function workersAnswer(env: Env, request: ChatRequest, asked: string, metadata: GatewayMetadata): Promise<ChatResult> {
  const model = workersModelFor(asked, env.TRIAL_AI_WORKERS_MODEL?.trim() || AI_WORKERS_MODEL);
  try {
    const result: unknown = await (env.AI.run as (model: string, input: Record<string, unknown>, options: unknown) => Promise<unknown>)(model, workersInput(request, asked), { ...gatewayOptions(env, metadata), extraHeaders: { "x-session-affinity": sessionAffinity(metadata) } });
    if (result instanceof ReadableStream) {
      const stream = await usableStream(openAiStream(result as ReadableStream<Uint8Array>));
      if (stream) return { stream };
      console.error("laterdog computers: Workers AI chat stream opened with an error");
      return { failed: `${model} on Workers AI answered with an error`, busy: false };
    }
    if (isAnswer(result) && result.error === undefined) return { answer: result };
    console.error("laterdog computers: Workers AI chat returned nothing usable");
    return { failed: `${model} on Workers AI returned nothing usable`, busy: false };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`laterdog computers: Workers AI chat failed: ${message}`);
    return workersFailure(model, message);
  }
}

async function anthropicAnswer(env: Env, body: MessagesRequest, metadata: GatewayMetadata): Promise<ChatResult> {
  try {
    const upstream = await env.AI.gateway(gatewayId(env)).run(withMetadata(anthropicGatewayRequest(body), metadata));
    if (upstream.ok && upstream.body) {
      if (body.stream) {
        const stream = await usableStream(chatCompletionStream(upstream.body));
        if (stream) return { stream };
        console.error("laterdog computers: Claude chat stream opened with an error or a refusal");
        return { failed: "Claude answered with an error or a refusal", busy: false };
      }
      const answer = chatCompletion(await upstream.json());
      if (answer) return { answer };
      console.error("laterdog computers: Claude chat returned nothing usable or refused");
      return { failed: "Claude returned nothing usable or refused", busy: false };
    }
    const detail = (await upstream.text().catch(() => "")).slice(0, 500);
    console.error(`laterdog computers: Claude chat answered ${upstream.status}: ${detail}`);
    return providerFailure("Claude", upstream.status);
  } catch (error) {
    console.error(`laterdog computers: Claude chat failed: ${error instanceof Error ? error.message : String(error)}`);
    return { failed: "Claude could not be reached", busy: false };
  }
}

const PROMPT_TOO_LARGE: Refusal = { status: 413, code: "prompt_too_large", message: `The included model takes prompts of up to about ${AI_MAX_PROMPT_TOKENS / 1000}k tokens. Start a new chat or send less.` };

type ChatAttempt = { provider: ChatSource; model?: string; budget: TokenBudget; cap?: TokenBudget; answer: (metadata: GatewayMetadata) => Promise<ChatResult> };

function standingAttempts(env: Env, request: ChatRequest, asked: string): ChatAttempt[] {
  const model = workersModelFor(asked, env.TRIAL_AI_WORKERS_MODEL?.trim() || AI_WORKERS_MODEL);
  const workers: ChatAttempt = { provider: "workers", model, budget: AI_BUDGET, answer: (metadata) => workersAnswer(env, request, asked, metadata) };
  const key = env.XAI_API_KEY?.trim();
  if (!key) return [workers];
  const grok = (budget: TokenBudget, maxOutput?: number): ChatAttempt => ({ provider: "grok", budget, answer: (metadata) => grokAnswer(env, request, key, metadata, maxOutput) });
  if (asked.startsWith("grok")) return [grok(GROK_BUDGET), workers, grok(AI_BUDGET)];
  if (!choosesWorkersModel(asked) && env.TRIAL_AI_FIRST?.trim() === "xai") return [grok(AI_BUDGET, WORKERS_MAX_OUTPUT_TOKENS), workers];
  return [workers, grok(AI_BUDGET)];
}

function chatAttempts(env: Env, request: ChatRequest, asked: string): ChatAttempt[] {
  const standing = standingAttempts(env, request, asked);
  if (!anthropicFirst(env) || asked.startsWith("grok") || choosesWorkersModel(asked)) return standing;
  const body = messagesRequest(request, anthropicModel(env));
  if (!body) return standing;
  return [{ provider: "anthropic", budget: AI_BUDGET, cap: anthropicBudget(env), answer: (metadata) => anthropicAnswer(env, body, metadata) }, ...standing];
}

function settleChat(reservation: Reservation, source: ChatSource, usage: TokenUsage, model?: string): Promise<void> {
  const counted = usage.total > 0 ? usage : { ...NO_USAGE, total: reservation.reserved };
  return reservation.settle(allowanceTokens(source, counted, model), chatSpend(source, counted, model));
}

function deliverChat(result: ChatAnswer, reservation: Reservation, waitUntil: Waiter, source: ChatSource, model?: string): Promise<Response> | Response {
  if ("answer" in result) return settleChat(reservation, source, usageOf(result.answer.usage), model).then(() => json(result.answer, 200, { "x-ai-engine": source }));
  const [toClient, toCount] = result.stream.tee();
  waitUntil(streamedUsage(toCount).then((usage) => settleChat(reservation, source, usage, model)).catch((error) => console.error(`laterdog computers: counting chat tokens failed: ${String(error)}`)));
  return new Response(toClient, { headers: { "content-type": "text/event-stream", "cache-control": "no-store", "x-ai-engine": source } });
}

async function chatGrant(request: Request, env: Env): Promise<Response> {
  const token = includedKey(request);
  if (!token) return apiError(NO_TRIAL, CHALLENGE);
  if (!env.DESKTOP_SIGNING_KEY) return apiError(NOT_INCLUDED);
  const account = await sha256Hex(token);
  if (!(await keyAllowed(env, account, "refuse"))) return apiError(TOO_MANY);
  if (!(await trials(env).tierFor(account))) return apiError(NO_TRIAL, CHALLENGE);
  const expiry = Math.floor(Date.now() / 1000) + 60 * 60;
  const proof = await signDesktopToken(env.DESKTOP_SIGNING_KEY, "included-ai/" + account, 0, expiry);
  return json({ token: "chat1." + account + "." + proof }, 200, { "cache-control": "no-store" });
}

async function chatAccount(request: Request, env: Env): Promise<string | null> {
  const owner = includedKey(request);
  if (owner) return sha256Hex(owner);
  const grant = /^chat1\.([a-f0-9]{64})\.(\d{1,12}\.[A-Za-z0-9_-]{43})$/.exec(bearerToken(request.headers.get("authorization")) ?? "");
  if (!grant || !env.DESKTOP_SIGNING_KEY) return null;
  return await verifyDesktopToken(env.DESKTOP_SIGNING_KEY, "included-ai/" + grant[1], 0, grant[2]!, Math.floor(Date.now() / 1000)) === "valid" ? grant[1]! : null;
}

async function chatModelsRequest(request: Request, env: Env): Promise<Response> {
  if (request.headers.has("origin")) return apiError(BROWSER_ORIGIN);
  const keySha256 = await chatAccount(request, env);
  if (!keySha256) return apiError(NO_TRIAL, CHALLENGE);
  if (!(await keyAllowed(env, keySha256, "refuse"))) return apiError(TOO_MANY);
  if (!(await trials(env).tierFor(keySha256))) return apiError(NO_TRIAL, CHALLENGE);
  if (!env.AI) return apiError(NOT_INCLUDED);
  const standing = env.TRIAL_AI_WORKERS_MODEL?.trim() || AI_WORKERS_MODEL;
  const typing = env.TYPING_AI_MODEL?.trim() || COMPLETE_DEFAULT_MODEL;
  const configured = [standing, ...Object.values(WORKERS_CHOICES), typing, VOICE_MODEL, transcribeModel(env), ...Object.values(DECIDE_MODELS)];
  const models = await catalogStatuses(env.AI as unknown as ModelCatalog, configured);
  const workers = models[0] ?? { model: standing, listed: null, retiresOn: null };
  return json({ workers, models, grok: Boolean(env.XAI_API_KEY?.trim()) }, 200, { "cache-control": "no-store" });
}

async function chatRequestHandler(request: Request, env: Env, waitUntil: (work: Promise<unknown>) => void): Promise<Response> {
  if (request.headers.has("origin")) return apiError(BROWSER_ORIGIN);
  const keySha256 = await chatAccount(request, env);
  if (!keySha256) return apiError(NO_TRIAL, CHALLENGE);
  if (!(await keyAllowed(env, keySha256, "refuse"))) return apiError(TOO_MANY);
  if (!env.AI) return apiError(NOT_INCLUDED);
  const body = await readBody(request, AI_MAX_BODY_BYTES);
  if (!body.ok) return body.response;
  const parsed = chatRequest(body.value, env.TRIAL_AI_MODEL?.trim() || AI_DEFAULT_MODEL);
  if (!parsed.ok) return apiError(parsed.refusal);
  const estimate = chatEstimate(parsed.request);
  if (estimate.prompt > AI_MAX_PROMPT_TOKENS) return apiError(PROMPT_TOO_LARGE);
  const registry = trials(env);
  const named = body.value && typeof body.value === "object" ? String((body.value as { model?: unknown }).model ?? "") : "";
  const retired = RETIRED_FREE_MODELS.has(named);
  const asked = retired ? STANDING_FREE_MODEL : named;
  if (retired) delete parsed.request.reasoning_effort;
  const tried = new Set<ChatAttempt["provider"]>();
  const failures: ChatFailure[] = [];
  let refusal: Refusal | null = null;
  for (const attempt of chatAttempts(env, parsed.request, asked)) {
    if (tried.has(attempt.provider)) continue;
    const capped = attempt.cap ? await reserveTokens(registry, keySha256, attempt.cap, estimate.reserve) : null;
    if (capped && !capped.ok) continue;
    const held = await reserveTokens(registry, keySha256, attempt.budget, estimate.reserve);
    if (!held.ok) {
      await capped?.reservation.refund();
      if (held.refusal.status === 401) return apiError(held.refusal, CHALLENGE);
      if (attempt.budget === AI_BUDGET || !refusal) refusal = held.refusal;
      continue;
    }
    tried.add(attempt.provider);
    const reservation = capped ? jointReservation(held.reservation, capped.reservation) : held.reservation;
    const result = await attempt.answer(gatewayMetadata(keySha256, held.reservation.tier));
    if (!("failed" in result)) {
      if (failures.length) console.warn(`laterdog computers: chat answered by ${attempt.provider} after: ${failures.map((failure) => failure.failed).join("; ")}`);
      return await deliverChat(result, reservation, waitUntil, attempt.provider, attempt.model);
    }
    failures.push(result);
    await reservation.refund();
  }
  if (tried.size === 0 && refusal) return apiError(refusal);
  return apiError(chatFailed(failures));
}

function includedLimits(env: Env, tier: Tier): Partial<Record<UsageKind, number>> | null {
  if (tier === "owner") return null;
  if (!includesAi(env, tier)) return { decisions: DECISIONS_PER_DAY, screen_checks: SCREEN_CHECKS_PER_DAY };
  const full = tier !== "trial";
  const voice = elevenLabsFor(env, tier);
  return {
    transcribe_seconds: TRANSCRIBE_SECONDS_PER_DAY,
    voice_chars: VOICE_CHARS_PER_DAY,
    ai_tokens: full ? AI_TOKENS_PER_DAY : AI_TRIAL_TOKENS_PER_DAY,
    grok_tokens: full ? GROK_TOKENS_PER_DAY : 0,
    completions: COMPLETIONS_PER_DAY,
    decisions: DECISIONS_PER_DAY,
    screen_checks: SCREEN_CHECKS_PER_DAY,
    tool_decisions: TOOL_DECISIONS_PER_DAY,
    ...(voice ? { elevenlabs_chars: voice.planCharsPerDay } : {}),
  };
}

async function usageCaller(request: Request, env: Env): Promise<{ ok: true; keySha256: string } | { ok: false; response: Response }> {
  if (request.headers.has("origin")) return { ok: false, response: apiError(BROWSER_ORIGIN) };
  const token = includedKey(request);
  if (!token) return { ok: false, response: apiError(NO_TRIAL, CHALLENGE) };
  const keySha256 = await sha256Hex(token);
  if (!(await keyAllowed(env, keySha256))) return { ok: false, response: apiError(TOO_MANY) };
  return { ok: true, keySha256 };
}

const usageDays = (url: URL) => Number(url.searchParams.get("days") ?? "30");

async function usageRequest(request: Request, env: Env, url: URL): Promise<Response> {
  const caller = await usageCaller(request, env);
  if (!caller.ok) return caller.response;
  const usage = await trials(env).usageFor(caller.keySha256, usageDays(url));
  if (!usage) return apiError(NO_TRIAL, CHALLENGE);
  return json({ ...usage, limits: includedLimits(env, usage.tier) });
}

async function ownerUsageRequest(request: Request, env: Env, url: URL): Promise<Response> {
  const caller = await usageCaller(request, env);
  if (!caller.ok) return caller.response;
  const report = await trials(env).ownerReport(caller.keySha256, usageDays(url));
  return report ? json(report) : apiError(NO_ENDPOINT);
}

const GRANT_DAY = /^\d{4}-\d{2}-\d{2}$/;
const GRANT_MAX_USD = 10_000_000;

function grantsFrom(value: unknown): Grant[] | null {
  const list = value && typeof value === "object" && !Array.isArray(value) ? (value as { grants?: unknown }).grants : undefined;
  if (!Array.isArray(list) || list.length > PROVIDERS.length) return null;
  const grants: Grant[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") return null;
    const { provider, usd, since } = item as { provider?: unknown; usd?: unknown; since?: unknown };
    if (typeof provider !== "string" || !(PROVIDERS as readonly string[]).includes(provider)) return null;
    if (typeof usd !== "number" || !Number.isFinite(usd) || usd <= 0 || usd > GRANT_MAX_USD) return null;
    if (typeof since !== "string" || !GRANT_DAY.test(since) || Number.isNaN(Date.parse(`${since}T00:00:00Z`))) return null;
    if (grants.some((grant) => grant.provider === provider)) return null;
    grants.push({ provider: provider as Provider, usd: Math.round(usd * 100) / 100, since });
  }
  return grants;
}

async function grantsRequest(request: Request, env: Env): Promise<Response> {
  const caller = await usageCaller(request, env);
  if (!caller.ok) return caller.response;
  const body = await readBody(request, 8 * 1024);
  if (!body.ok) return body.response;
  const grants = grantsFrom(body.value);
  if (!grants) return apiError({ status: 422, code: "invalid_grants", message: "Send { \"grants\": [{ \"provider\", \"usd\", \"since\": \"YYYY-MM-DD\" }] }." });
  const saved = await trials(env).setGrants(caller.keySha256, grants);
  return saved ? json({ grants: saved }) : apiError(NO_ENDPOINT);
}

async function serve(request: Request, env: Env, via: Via, ctx?: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  const target = route(request.method, url.pathname);
  try {
    if (via === "binding" && target.kind !== "health" && !url.pathname.startsWith("/v1/")) return apiError(NO_ENDPOINT);
    const box = boxRoute(request.method, url.pathname);
    if (box) {
      const identified = await identify(request, env, via);
      if (!identified.ok) return identified.response;
      const owner = identified.caller;
      return await boxRequest(box, request, { boxes: env.BOX, state: env.BOX_STATE, perBox: Number(env.BOX_DOGS_PER_BOX) || BOX_DOGS_PER_BOX }, {
        person: registryName(owner), trial: trialLimited(owner) && !owner.home, operator: owner.operator === true,
        computers: async () => await owner.registry.list(),
      });
    }
    const artifacts = artifactsRoute(request.method, url.pathname);
    if (artifacts) {
      const identified = await identify(request, env, via);
      if (!identified.ok) return identified.response;
      const owner = identified.caller;
      return await artifactsRequest(artifacts, request, { bucket: env.BOX_STATE }, {
        person: registryName(owner), trial: trialLimited(owner) && !owner.home,
      });
    }
    switch (target.kind) {
      case "health":
        return new Response("ok\n", { headers: { "cache-control": "no-store" } });
      case "redirect":
        return new Response(null, { status: 302, headers: { location: target.location, "cache-control": "no-store", "referrer-policy": "no-referrer" } });
      case "desktop":
        return await computer(env, target.id).fetch(request);
      case "not_found":
        return target.api ? apiError(NO_ENDPOINT) : new Response("Not found\n", { status: 404 });
      case "method_not_allowed":
        return apiError({ status: 405, code: "method_not_allowed", message: `Use ${target.allow.join(" or ")}.` }, { allow: target.allow.join(", ") });
      case "trial_page":
        return await trialPageRequest(request, env, url);
      case "trial_offer":
        if (request.headers.has("origin")) return apiError(BROWSER_ORIGIN);
        return json({ ...trialOffer(trialPolicy(env)), ...includedField(env, null), ...(squareConfigured(env) ? { planOffered: true } : {}) });
      case "decide":
        return await decideRequest(request, env);
      case "mcp":
        return await mcpRequest(request, env, via, url);
      case "voices":
        return await voicesRequest(request, env);
      case "plan":
        return await planRequest(target.op, request, env, url);
      case "plan_done":
        return await planDonePage(env, url);
      case "chat_grant":
        return await chatGrant(request, env);
      case "chat_models":
        return await chatModelsRequest(request, env);
      case "chat":
        return await chatRequestHandler(request, env, (work) => (ctx ? ctx.waitUntil(work) : void work));
      case "complete":
        return await completeHandler(request, env);
      case "speak":
        return await speakRequest(request, env, url, target.voiceId, (work) => (ctx ? ctx.waitUntil(work) : void work));
      case "transcribe":
        return await transcribeRequest(request, env, (work) => (ctx ? ctx.waitUntil(work) : void work));
      case "usage":
        return await usageRequest(request, env, url);
      case "usage_owner":
        return await ownerUsageRequest(request, env, url);
      case "usage_grants":
        return await grantsRequest(request, env);
      case "trial_start":
        return await startTrialFromApp(request, env);
      case "home_grant":
        if (via !== "binding") return apiError(NO_ENDPOINT);
        return await grantHome(request, env);
      case "home_name":
        if (via !== "binding") return apiError(NO_ENDPOINT);
        return await nameHome(request, env);
      case "task_line":
      case "pool":
      case "trial":
      case "trial_grant":
      case "collection":
      case "environments":
      case "computer": {
        const identified = await identify(request, env, via, target.kind === "trial" && target.op === "status");
        if (!identified.ok) return identified.response;
        const { caller } = identified;
        if (target.kind === "pool") return await poolRequest(target.op, target.chat, request, env, caller);
        if (target.kind === "task_line") return await taskLineRequest(target.op, target.id, request, env, url, caller);
        if (target.kind === "trial") return await trialRequest(target.op, env, caller);
        if (target.kind === "trial_grant") return await grantTrial(request, env, caller);
        if (target.kind === "collection") return target.op === "list" ? await listComputers(caller) : await createComputer(request, env, caller);
        if (target.kind === "environments") return await environmentsRequest(target.op, request, env, caller);
        return await computerRequest(target.op, target.id, request, env, url, caller);
      }
    }
  } catch (error) {
    const path = url.pathname.replace(/^(\/desktop\/[^/]+\/)[^/]+/, "$1<token>");
    console.error(`laterdog computers: ${request.method} ${path} failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
    return apiError({ status: 500, code: "internal", message: "Something went wrong; the error was logged." });
  }
}

export default {
  fetch: (request: Request, env: Env, ctx: ExecutionContext): Promise<Response> => serve(request, env, "public", ctx),
  scheduled: (_controller: ScheduledController, env: Env, ctx: ExecutionContext): void => ctx.waitUntil(runRetireDaily(env)),
} satisfies ExportedHandler<Env>;

export class ComputersApi extends WorkerEntrypoint<Env> {
  override fetch(request: Request): Promise<Response> {
    return serve(request, this.env, "binding", this.ctx);
  }
}
