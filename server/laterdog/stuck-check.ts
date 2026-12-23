import { existsSync, readFileSync } from "node:fs";

import type { AppConfig } from "../config.ts";
import { writeFileAtomic } from "../atomic.ts";
import { redactSecretsInText } from "../redact.ts";
import { computersConnection, computersKey } from "./cloud-computers.ts";
import { BLOCKED, plain, settledReply, type PromiseNudgeHost } from "./promise-nudge.ts";

export const STUCK_NUDGE =
  "[later.dog note, not typed by the person: you ended your turn saying you are stuck, and there looks to be a way to carry on " +
  "that needs nothing from them. Try another way now and finish what you can. Do not work around an approval, a sign-in, " +
  "a key or a payment; if you do need the person, say in one line what you need.]";

export const STUCK_QUESTION = {
  type: "noul" as const,
  instructions:
    "`last_reply` ends an assistant's turn on `request`. Can the assistant still make real progress right now, on its own, by trying another way?",
  criteria: {
    true: "The reply gives up or reports a failure that a retry, another method or a workaround with the tools the assistant already has could get past.",
    false: "The work is finished, or it needs the person to answer, choose, approve, sign in, supply something, pay or act, or it waits on something else, or nothing else can be tried.",
  },
};

export const STUCK_MIN_PROBABILITY = 0.85;
export const STUCK_TIMEOUT_MS = 4_000;
const TAIL_CHARS = 400;
const REQUEST_CHARS = 2_000;
const REPLY_CHARS = 4_000;
const THREADS_KEPT = 5_000;

const PERSONS_CALL =
  /\b(?:approv\w*|permissions?|go-?ahead|consent|sign(?:ed|ing)?[ -]?(?:in|into|up)|log(?:ged|ging)?[ -]?(?:in|into)|logins?|passwords?|passcode|passkey|verification|one[ -]time code|2fa|two[ -]factor|captcha|credentials?|api[ -]?keys?|keys?|tokens?|secrets?|pay(?:s|ing|ment|ments)?|paid|purchas\w*|buy(?:s|ing)?|bought|billing|invoices?|credit card|card number|charg(?:e|es|ed|ing)|money|refund\w*|subscri\w*)\b|[$€£]\s?\d/;

export function stuckWording(reply: string): boolean {
  return BLOCKED.test(plain(reply).slice(-TAIL_CHARS));
}

export function personsCall(text: string): boolean {
  return PERSONS_CALL.test(plain(text));
}

export interface StuckState {
  request: string;
  last_reply: string;
}

export function stuckState(request: string, reply: string): StuckState {
  return {
    request: redactSecretsInText(request).slice(0, REQUEST_CHARS),
    last_reply: redactSecretsInText(reply).slice(-REPLY_CHARS),
  };
}

export type StuckAnswer = { ok: true; p: number } | { ok: false; reason: "refused" | "timeout" | "failed" };
export type StuckDecide = (state: StuckState) => Promise<StuckAnswer>;

export function decideUrl(api: string): string | null {
  const root = api.replace(/\/+$/, "");
  return root.endsWith("/v1") ? `${root.slice(0, -"/v1".length)}/mcp` : null;
}

const fields = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

export function includedDecide(
  cfg: AppConfig,
  options: { fetch?: typeof fetch; timeoutMs?: number } = {},
): StuckDecide | null {
  if (cfg.decider?.enabled === false) return null;
  let url: string | null;
  let key: string;
  try {
    const connection = computersConnection();
    if (!connection) return null;
    url = decideUrl(connection.api);
    key = computersKey(connection);
  } catch {
    return null;
  }
  if (!url) return null;
  const endpoint = url;
  return async (state) => {
    const signal = AbortSignal.timeout(options.timeoutMs ?? STUCK_TIMEOUT_MS);
    try {
      const response = await (options.fetch ?? fetch)(endpoint, {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "decide", arguments: { state, questions: { can_proceed: STUCK_QUESTION } } } }),
        redirect: "error",
        signal,
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        return { ok: false, reason: "refused" };
      }
      const result = fields(fields(await response.json()).result);
      if (result.isError === true) return { ok: false, reason: "refused" };
      const p = fields(fields(fields(result.structuredContent).answers).can_proceed).noul;
      return typeof p === "number" && p >= 0 && p <= 1 ? { ok: true, p } : { ok: false, reason: "failed" };
    } catch {
      return { ok: false, reason: signal.aborted ? "timeout" : "failed" };
    }
  };
}

export interface StuckLedger {
  has(threadId: string): boolean;
  add(threadId: string): boolean;
}

export function fileStuckLedger(file: string): StuckLedger {
  let held: Set<string> | null = null;
  const load = (): Set<string> => {
    if (held) return held;
    if (!existsSync(file)) return (held = new Set());
    const saved = JSON.parse(readFileSync(file, "utf8")) as unknown;
    if (!Array.isArray(saved)) throw new Error(`${file} is not a list of chats`);
    return (held = new Set(saved.filter((entry): entry is string => typeof entry === "string")));
  };
  return {
    has(threadId) {
      try { return load().has(threadId); } catch { return true; }
    },
    add(threadId) {
      try {
        const next = [...load(), threadId].slice(-THREADS_KEPT);
        writeFileAtomic(file, JSON.stringify(next), { mode: 0o600 });
        held = new Set(next);
        return true;
      } catch {
        return false;
      }
    },
  };
}

export type StuckOutcome =
  | "nudged"
  | "not-confident"
  | "persons-call"
  | "no-service"
  | "refused"
  | "timeout"
  | "failed"
  | "moved-on"
  | "not-sent";

export interface StuckCheckHost extends Pick<PromiseNudgeHost, "path" | "request" | "ownerAutoDog" | "free" | "start" | "log"> {
  enabled(): boolean;
  nudgedByPromise(threadId: string): string | undefined;
  decider(): StuckDecide | null;
  ledger: StuckLedger;
  note(outcome: StuckOutcome, about: { threadId: string; botId: string; p?: number }): void;
}

export function createStuckChecks(host: StuckCheckHost) {
  const asking = new Set<string>();
  const log = host.log ?? ((line: string) => console.info(line));

  const check = async (threadId: string, turnId: string): Promise<void> => {
    if (!host.enabled() || asking.has(threadId)) return;
    const requestMessageId = host.request(threadId);
    if (!requestMessageId || host.nudgedByPromise(threadId) === requestMessageId || host.ledger.has(threadId)) return;
    const botId = host.ownerAutoDog(threadId);
    if (!botId) return;
    const path = host.path(threadId);
    const reply = settledReply(path, turnId, requestMessageId);
    if (!reply?.text || reply.needsYou || !stuckWording(reply.text)) return;
    const about = { threadId, botId };
    const request = path.find((message) => message.id === requestMessageId)?.text ?? "";
    if (personsCall(reply.text) || personsCall(request)) return host.note("persons-call", about);
    const decide = host.decider();
    if (!decide) return host.note("no-service", about);
    asking.add(threadId);
    try {
      const answer = await decide(stuckState(request, reply.text));
      if (!answer.ok) return host.note(answer.reason, about);
      const judged = { ...about, p: Math.round(answer.p * 100) / 100 };
      if (answer.p < STUCK_MIN_PROBABILITY) return host.note("not-confident", judged);
      if (!host.enabled() || host.request(threadId) !== requestMessageId || !host.free(botId, threadId)
        || settledReply(host.path(threadId), turnId, requestMessageId)?.id !== reply.id) return host.note("moved-on", judged);
      if (!host.ledger.add(threadId)) return host.note("not-sent", judged);
      try {
        await host.start(botId, threadId, STUCK_NUDGE, requestMessageId);
      } catch (error) {
        log(`stuck check: ${threadId} could not carry on: ${error instanceof Error ? error.message : String(error)}`);
        return host.note("not-sent", judged);
      }
      host.note("nudged", judged);
    } finally {
      asking.delete(threadId);
    }
  };

  return {
    settled(threadId: string, turnId: string): Promise<void> {
      return check(threadId, turnId).catch((error: unknown) => {
        log(`stuck check: ${threadId}: ${error instanceof Error ? error.message : String(error)}`);
      });
    },
  };
}
