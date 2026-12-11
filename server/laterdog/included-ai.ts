import type { ProviderDriver } from "../contracts.ts";
import { createOpenAIChatRuntime } from "../drivers/openai-chat.ts";
import { savedTrial } from "./cloud-computers.ts";
import { planOfferedNow } from "./cloud-trial.ts";
import { trialAi } from "./included-trial.ts";

export const INCLUDED_AI_DRIVER = "laterdogAi";
export const INCLUDED_AI_INSTANCE = "laterdogAi";
export const INCLUDED_GROK_DRIVER = "laterdogGrok";
export const INCLUDED_GROK_INSTANCE = "laterdogGrok";
export const INCLUDED_AI_INSTANCES: readonly string[] = [INCLUDED_AI_INSTANCE, INCLUDED_GROK_INSTANCE];
const FALLBACK_URL = "https://cloud.later.dog/v1/ai";
const INCLUDED_CONTEXT_WINDOW = 100_000;
export const FREE_MODEL_ID = "kimi-k2.6";
const FREE_MODELS = {
  default: FREE_MODEL_ID,
  options: [
    { id: FREE_MODEL_ID, label: "DeepSeek V4.1 Flash", contextWindow: INCLUDED_CONTEXT_WINDOW },
    { id: "glm-5.3", label: "GLM 5.3", contextWindow: INCLUDED_CONTEXT_WINDOW },
    { id: "gpt-oss-120b", label: "GPT-OSS 120B", contextWindow: INCLUDED_CONTEXT_WINDOW },
    { id: "qwen3.8-27b", label: "Qwen 3.8 27B", contextWindow: INCLUDED_CONTEXT_WINDOW },
  ],
};
const GROK_MODELS = { default: "grok-4.3", options: [{ id: "grok-4.3", label: "Grok (free)", contextWindow: INCLUDED_CONTEXT_WINDOW }] };
const ACCOUNTS = "Claude, ChatGPT, Grok or Cursor";
const onCloudHome = () => process.env.LATERDOG_CLOUD_ROLE === "home";
const NOT_STARTED = "Start the free trial to use the free models.";
const HOME_SETTING_UP = `The free models are still being set up on your later.dog Cloud. Try again in a minute, or sign in to ${ACCOUNTS}.`;
const ENDED = `Your free trial has ended. Sign in to ${ACCOUNTS} to keep going.`;
const ENDED_WITH_PLAN = `Your free trial has ended. Sign in to ${ACCOUNTS}, or keep going on later.dog Cloud in Settings → Computer.`;
const HOME_LAPSED = `The free models on your later.dog Cloud are renewing. Try again a little later, or sign in to ${ACCOUNTS}.`;
const ended = () => (onCloudHome() ? HOME_LAPSED : planOfferedNow() ? ENDED_WITH_PLAN : ENDED);
const DAILY = `You've used today's free messages. They come back tomorrow, or sign in to ${ACCOUNTS} to keep going now.`;
const BUSY = `The free model is busy right now. Try again in a minute, or sign in to ${ACCOUNTS}.`;
const FAILED = (what: string) => `${what} Try again in a few minutes, or sign in to ${ACCOUNTS}.`;
const sentence = (text: string) => (/[.!?]$/.test(text) ? text : `${text}.`);
const FULL_TODAY = `The free models are at today's limit for everyone. They're back tomorrow, or sign in to ${ACCOUNTS} to keep going now.`;
const TOO_LARGE = "That was too much for the free model to take in at once, most likely a large screenshot. Try again, or start a new chat.";
const CHAT_TOO_LONG = `This chat is now too long for the free model. Start a new chat, or sign in to ${ACCOUNTS} to keep going here.`;

export function includedAiError(status: number, body: string): string | undefined {
  let code = "";
  let message = "";
  try {
    const error = (JSON.parse(body) as { error?: { code?: unknown; message?: unknown } }).error;
    code = String(error?.code ?? "");
    message = typeof error?.message === "string" ? error.message.trim().slice(0, 600) : "";
  } catch { code = ""; }
  if (status === 401) return ended();
  if (status === 413) return code === "prompt_too_large" ? CHAT_TOO_LONG : TOO_LARGE;
  if (status === 429 && code === "daily_limit") return DAILY;
  if (code === "busy_today") return FULL_TODAY;
  if (status === 429 || (status === 503 && !code)) return BUSY;
  if (status === 503 && code === "busy" && message) return FAILED(sentence(message));
  if (status >= 500) return FAILED(code === "upstream_failed" && message ? sentence(message) : `The free models' service answered ${status}.`);
  return undefined;
}

const notReady = () => (savedTrial()?.ended ? ended() : onCloudHome() ? HOME_SETTING_UP : NOT_STARTED);

function includedDriver(driverKind: string, displayName: string, models: typeof FREE_MODELS, reasonsInContent: boolean, account = trialAi): ProviderDriver<Record<string, never>> {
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
        requestBody: (model, messages, stream) => ({ model, messages, stream }),
        httpErrorLabel: displayName,
        errorText: includedAiError,
        missingKeyError: notReady(),
        unavailableReason: notReady(),
        timeoutMs: 120_000,
        generateModel: () => models.default,
        reasoningInContent: () => reasonsInContent,
        computerUse: true,
        nudgeAnnouncedAction: true,
        nativeLog: {
          source: "laterdog.ai.chat.completions",
          outgoing: (_turn, messages, model) => ({ model, messageCount: messages.length }),
          incoming: ({ text, usage }) => ({ text, usage }),
        },
      });
    },
  };
}

export const IncludedAiDriver = includedDriver(INCLUDED_AI_DRIVER, "DeepSeek (free)", FREE_MODELS, true);
export const IncludedGrokDriver = includedDriver(INCLUDED_GROK_DRIVER, "Grok (free)", GROK_MODELS, false);


export function includedGuestDriver(kind: string, api: string, readToken: () => string) {
  const account = () => ({ api, token: readToken(), included: true as const });
  return kind === INCLUDED_AI_DRIVER ? includedDriver(kind, "DeepSeek (free)", FREE_MODELS, true, account)
    : kind === INCLUDED_GROK_DRIVER ? includedDriver(kind, "Grok (free)", GROK_MODELS, false, account) : null;
}
