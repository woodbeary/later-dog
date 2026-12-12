import { readFile } from "node:fs/promises";

const CONTEXT_EVENTS = new Set(["SessionStart", "UserPromptSubmit"]);
export const HOOK_BUDGET_MS = 4_000;
export const HOOK_SEND_MAX_BYTES = 960_000;
const SIZED_ABOVE_BYTES = 4_096;
export const SIZED_TOOLS: readonly string[] = ["Write", "Edit", "MultiEdit", "NotebookEdit", "apply_patch"];
const HOOK_HELPER = /(?:^|\/)hooks\/laterdog-hook\.(?:ts|js)$/;
const LOCAL_URL = /^https?:\/\/127\.0\.0\.1(:\d+)?$/;

export interface HookAnswer {
  stdout: string;
  code: number;
}

export interface HookTarget {
  url: string;
  tokenFile: string;
}

export interface HookAnswerOptions extends HookTarget {
  payload: unknown;
  budgetMs?: number;
  requireReply?: boolean;
  fetch?: typeof fetch;
}

export function hookBudget(env: Record<string, string | undefined>): number {
  const requested = Number(env.LATERDOG_HOOK_TIMEOUT_MS);
  return Number.isFinite(requested) && requested > 0 ? Math.min(requested, HOOK_BUDGET_MS) : HOOK_BUDGET_MS;
}

function shellWords(command: string): string[] | null {
  const words: string[] = [];
  const pattern = /'((?:[^']|'\\'')*)'|(\S+)/g;
  for (const match of command.matchAll(pattern)) {
    if (match[1] !== undefined) words.push(match[1].replace(/'\\''/g, "'"));
    else if (/['"\\$`]/.test(match[2]!)) return null;
    else words.push(match[2]!);
  }
  return words;
}

export function laterdogHookTarget(command: string): HookTarget | null {
  const words = shellWords(command.trim());
  if (!words || words.length !== 4) return null;
  const [, helper, url, tokenFile] = words as [string, string, string, string];
  if (!HOOK_HELPER.test(helper) || !LOCAL_URL.test(url) || !tokenFile.startsWith("/")) return null;
  return { url, tokenFile };
}

export interface SizedText {
  laterdogBytes: number;
}

export function sizedBytes(value: unknown): number | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const bytes = (value as Partial<SizedText>).laterdogBytes;
  return typeof bytes === "number" && Number.isFinite(bytes) && bytes >= 0 ? bytes : null;
}

function sized(value: unknown): unknown {
  if (typeof value === "string") {
    const bytes = Buffer.byteLength(value);
    return bytes > SIZED_ABOVE_BYTES ? { laterdogBytes: bytes } satisfies SizedText : value;
  }
  if (Array.isArray(value)) return value.map(sized);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, sized(inner)]));
  return value;
}

export function hookBody(event: string, payload: Record<string, unknown>): string | null {
  const whole = JSON.stringify({ event, payload });
  if (Buffer.byteLength(whole) <= HOOK_SEND_MAX_BYTES) return whole;
  const input = payload.tool_input;
  if (event !== "PreToolUse" || !SIZED_TOOLS.includes(String(payload.tool_name ?? "")) || !input || typeof input !== "object") return null;
  const shrunk = JSON.stringify({ event, payload: { ...payload, tool_input: sized(input) } });
  return Buffer.byteLength(shrunk) <= HOOK_SEND_MAX_BYTES ? shrunk : null;
}

export async function answerHook(options: HookAnswerOptions): Promise<HookAnswer> {
  const unavailable: HookAnswer = { stdout: "", code: options.requireReply ? 2 : 0 };
  const payload = options.payload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return unavailable;
  const record = payload as Record<string, unknown>;
  const event = typeof record.hook_event_name === "string" ? record.hook_event_name : "";
  if (!event || !LOCAL_URL.test(options.url) || !options.tokenFile) return unavailable;
  const token = await readFile(options.tokenFile, "utf8").then((text) => text.trim(), () => "");
  if (!token) return unavailable;
  const body = hookBody(event, record);
  if (!body) return unavailable;
  const budgetMs = options.budgetMs ?? HOOK_BUDGET_MS;
  try {
    const response = await (options.fetch ?? fetch)(`${options.url}/api/internal/hook`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body,
      redirect: "error",
      signal: AbortSignal.timeout(Math.max(200, budgetMs - 300)),
    });
    if (!response.ok) return unavailable;
    const reply = (await response.json().catch(() => null)) as { ok?: unknown; hookSpecificOutput?: unknown; context?: unknown; continue?: unknown; stopReason?: unknown } | null;
    if (reply && typeof reply === "object" && reply.hookSpecificOutput && typeof reply.hookSpecificOutput === "object") {
      const stop = event === "PostToolUse" && reply.continue === false ? { continue: false, ...(typeof reply.stopReason === "string" ? { stopReason: reply.stopReason } : {}) } : {};
      return { stdout: JSON.stringify({ ...stop, hookSpecificOutput: reply.hookSpecificOutput }), code: 0 };
    }
    if (reply && typeof reply === "object" && typeof reply.context === "string" && reply.context && CONTEXT_EVENTS.has(event)) {
      return { stdout: reply.context, code: 0 };
    }
    if (reply?.ok === true) return { stdout: "", code: 0 };
    return unavailable;
  } catch {
    return unavailable;
  }
}
