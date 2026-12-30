import type { EffortLevel, ProviderDriver } from "../contracts.ts";
import { createOpenAIChatRuntime, type ChatServedBy, type ChatServedNote } from "../drivers/openai-chat.ts";
import { STANDARD_EFFORT_LEVELS } from "../../shared/effort.ts";
import { FREE_MODEL_EFFORT, STANDING_FREE_MODEL } from "../../shared/free-models.ts";
import { modelName } from "../../shared/model-names.ts";
import { modelBackNotice } from "./model-change.ts";
import { savedTrial } from "./cloud-computers.ts";
import { planOfferedNow } from "./cloud-trial.ts";
import { trialAi } from "./included-trial.ts";
import { includedAiRefused, includedAiWithheld, NO_FREE_AI } from "./own-ai.ts";
import { FREE_ACCOUNT_INSTANCE } from "./free-account.ts";
import { nextUtcMidnight, type UsageLimit } from "./usage-limit-error.ts";

export const INCLUDED_AI_DRIVER = "laterdogAi";
export const INCLUDED_AI_INSTANCE = FREE_ACCOUNT_INSTANCE;
export const INCLUDED_GROK_DRIVER = "laterdogGrok";
export const INCLUDED_AI_INSTANCES: readonly string[] = [INCLUDED_AI_INSTANCE];
export const FREE_ACCOUNT_NAME = "later.dog";
const FALLBACK_URL = "https://cloud.later.dog/v1/ai";
const INCLUDED_CONTEXT_WINDOW = 100_000;
export const FREE_MODEL_ID = STANDING_FREE_MODEL;
const FREE_CHOICES = [
  { id: FREE_MODEL_ID, label: "DeepSeek V4.1 Flash", servedAs: "deepseek-v4.1-flash" },
  { id: "gpt-oss-120b", label: "GPT-OSS 120B", servedAs: "gpt-oss-120b" },
  { id: "qwen3.8-27b", label: "Qwen 3.8 27B", servedAs: "qwen3.8-27b" },
] as const;
const TEXT_ONLY_CHOICES: ReadonlySet<string> = new Set(["gpt-oss-120b"]);
interface IncludedModels {
  default: string;
  options: Array<{ id: string; label: string; contextWindow: number; effortLevels: readonly EffortLevel[]; defaultEffort?: EffortLevel }>;
}
export const FREE_GROK_MODEL = "grok-4.3";
const FREE_MODELS: IncludedModels = {
  default: FREE_MODEL_ID,
  options: [
    ...FREE_CHOICES.map(({ id, label }) => ({ id, label, contextWindow: INCLUDED_CONTEXT_WINDOW, effortLevels: FREE_MODEL_EFFORT[id].levels, defaultEffort: FREE_MODEL_EFFORT[id].standing })),
    { id: FREE_GROK_MODEL, label: "Grok", contextWindow: INCLUDED_CONTEXT_WINDOW, effortLevels: [] },
  ],
};
const asksGrok = (model: string) => model.toLowerCase().startsWith("grok");
const ACCOUNTS = "Claude, ChatGPT, Grok or Cursor";
const onCloudHome = () => process.env.LATERDOG_CLOUD_ROLE === "home";
const HOME_SETTING_UP = `Your later.dog Cloud is still being set up. Try again in a minute, or sign in to ${ACCOUNTS}, or add your own API key.`;
const ENDED = `Your free trial has ended. Sign in to ${ACCOUNTS} to keep going.`;
const ENDED_WITH_PLAN = `Your free trial has ended. Sign in to ${ACCOUNTS}, or keep going on later.dog Cloud in Settings → Computer.`;
const HOME_LAPSED = `Your later.dog Cloud is renewing. Try again a little later, or sign in to ${ACCOUNTS}, or add your own API key.`;
const ended = () => (onCloudHome() ? HOME_LAPSED : planOfferedNow() ? ENDED_WITH_PLAN : ENDED);
const DAILY = `You've used today's included messages. They come back tomorrow, or sign in to ${ACCOUNTS} to keep going now.`;
const BUSY = `The included model is busy right now. Try again in a minute, or sign in to ${ACCOUNTS}.`;
const FAILED = (what: string) => `${what} Try again in a few minutes, or sign in to ${ACCOUNTS}.`;
const sentence = (text: string) => (/[.!?]$/.test(text) ? text : `${text}.`);
const FULL_TODAY = `The included models are at today's limit for everyone. They're back tomorrow, or sign in to ${ACCOUNTS} to keep going now.`;
const TOO_LARGE = "That was too much for the included model to take in at once, most likely a large screenshot. Try again, or start a new chat.";
const CHAT_TOO_LONG = `This chat is now too long for the included model. Start a new chat, or sign in to ${ACCOUNTS} to keep going here.`;

function serviceError(body: string): { code: string; message: string } {
  try {
    const error = (JSON.parse(body) as { error?: { code?: unknown; message?: unknown } }).error;
    return { code: String(error?.code ?? ""), message: typeof error?.message === "string" ? error.message.trim().slice(0, 600) : "" };
  } catch {
    return { code: "", message: "" };
  }
}

export function includedAiLimit(status: number, body: string, now = Date.now()): UsageLimit | undefined {
  const { code } = serviceError(body);
  if ((status === 429 && code === "daily_limit") || code === "busy_today") return { kind: "daily", resetsAt: nextUtcMidnight(now), scope: "model" };
  return undefined;
}

export function includedAiError(status: number, body: string): string | undefined {
  const { code, message } = serviceError(body);
  if (status === 401) return includedAiWithheld() && !savedTrial()?.ended ? NO_FREE_AI : ended();
  if (code === "own_key_required") return NO_FREE_AI;
  if (status === 413) return code === "prompt_too_large" ? CHAT_TOO_LONG : TOO_LARGE;
  if (status === 429 && code === "daily_limit") return DAILY;
  if (code === "busy_today") return FULL_TODAY;
  if (status === 429 || (status === 503 && !code)) return BUSY;
  if (status === 503 && code === "busy" && message) return FAILED(sentence(message));
  if (status >= 500) return FAILED(code === "upstream_failed" && message ? sentence(message) : `The included model service answered ${status}.`);
  return undefined;
}

const SERVING_ENGINES = new Set(["workers", "grok", "anthropic"]);

function workersName(model: string | undefined, asked: string): string | undefined {
  if (!model) return (FREE_CHOICES.find((choice) => choice.id === asked) ?? FREE_CHOICES[0]).label;
  const served = model.toLowerCase().split("/").pop() ?? "";
  return FREE_CHOICES.find((choice) => served.startsWith(choice.servedAs))?.label;
}

function servedName(served: ChatServedBy, asked: string): string | undefined {
  if (served.engine === "grok") return "Grok";
  if (served.engine === "anthropic") {
    const family = served.model ? modelName(served.model) : undefined;
    return family && family !== served.model ? `Claude ${family}` : "Claude";
  }
  return served.engine === "workers" ? workersName(served.model, asked) : undefined;
}

const capitalized = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

export function servedNote(served: ChatServedBy, asked: string): ChatServedNote | undefined {
  const engine = served.engine;
  if (!engine || !SERVING_ENGINES.has(engine)) return undefined;
  const grokChosen = asksGrok(asked);
  const chosen = grokChosen ? "Grok" : FREE_CHOICES.find((choice) => choice.id === asked)?.label ?? "the included model";
  const name = servedName(served, asked);
  const label = name ?? served.model;
  const note = (notice: string): ChatServedNote => ({ ...(label ? { label } : {}), notice });
  const back: ChatServedNote = { back: modelBackNotice(capitalized(chosen)) };
  if (grokChosen) {
    if (engine === "grok") return back;
    if (engine === "workers") return note(`Today's included Grok is used up or unavailable, so ${name ?? "another included model"} is answering.`);
    return note(`${name ?? "Another model"} is answering instead of Grok.`);
  }
  if (engine === "workers") return !name ? undefined : name === chosen ? back : note(`${name} is answering instead of ${chosen}.`);
  if (engine === "grok") return note(`Grok is answering instead of ${chosen}.`);
  return note(`${name ?? "Another model"} is answering instead of ${chosen}.`);
}

const notReady = () => (savedTrial()?.ended ? ended() : onCloudHome() && !includedAiWithheld() ? HOME_SETTING_UP : NO_FREE_AI);

function includedDriver(driverKind: string, account = trialAi): ProviderDriver<Record<string, never>> {
  const displayName = FREE_ACCOUNT_NAME;
  const models = FREE_MODELS;
  return {
    driverKind,
    metadata: { displayName, supportsMultipleInstances: false },
    models,
    decodeConfig: () => ({}),
    defaultConfig: () => ({}),

    async create(input) {
      return createOpenAIChatRuntime({
        input,
        driverKind,
        apiKey: () => account()?.token ?? "",
        apiUrl: account()?.api ?? FALLBACK_URL,
        models: () => models,
        effortLevels: STANDARD_EFFORT_LEVELS,
        requestBody: (model, messages, stream, effort) => ({ model, messages, stream, ...(effort ? { reasoning_effort: effort } : {}) }),
        httpErrorLabel: displayName,
        errorText: (status, body) => {
          const text = includedAiError(status, body);
          if (text === NO_FREE_AI) includedAiRefused();
          return text;
        },
        limitOf: includedAiLimit,
        missingKeyError: notReady(),
        unavailableReason: notReady(),
        timeoutMs: 120_000,
        generateModel: () => models.default,
        reasoningInContent: (model) => !asksGrok(model),
        computerUse: true,
        imageInput: (model) => !TEXT_ONLY_CHOICES.has(model),
        nudgeAnnouncedAction: true,
        servedBy: (served, asked) => servedNote(served, asked),
        nativeLog: {
          source: "laterdog.ai.chat.completions",
          outgoing: (_turn, messages, model) => ({ model, messageCount: messages.length }),
          incoming: ({ text, usage, servedBy }) => ({ text, usage, ...servedBy }),
        },
      });
    },
  };
}

export const IncludedAiDriver = includedDriver(INCLUDED_AI_DRIVER);

export function includedGuestDriver(kind: string, api: string, readToken: () => string) {
  const account = () => ({ api, token: readToken(), included: true as const });
  return kind === INCLUDED_AI_DRIVER || kind === INCLUDED_GROK_DRIVER ? includedDriver(kind, account) : null;
}
