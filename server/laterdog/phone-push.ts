import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "../atomic.ts";
import type { Notification } from "../notify.ts";
import { replyable } from "../../shared/notification.ts";
import type { DiagnosticDetails, DiagnosticFields } from "./diagnostics-journal.ts";
import { createPushGate } from "./push-gate.ts";

export const EXPO_PUSH_URL = "https://exp.host/--/api/v2/push/send";
export const EXPO_RECEIPTS_URL = "https://exp.host/--/api/v2/push/getReceipts";
export const EXPO_PUSH_TOKEN = /^Expo(?:nent)?PushToken\[[A-Za-z0-9_-]{8,128}\]$/;
export const PUSH_DECISION = "push.decision";
export const PUSH_RECEIPT = "push.receipt";
export const PUSH_DEVICE = "push.device";
const MAX_TOKENS = 20;
const RECEIPT_DELAY_MS = 60_000;
const TEST_RECEIPT_DELAY_MS = 4_000;
const FIELD_CHARS = 160;
const URGENT = new Set<string>(["approval", "question", "takeover", "phone"]);
export const REPLY_CATEGORY = "reply";

export type PushApp = "later.dog" | "expo-go";
export type PushNote = (kind: string, details: DiagnosticDetails) => void;

export interface PushStatus {
  registered: boolean;
  app: "later.dog" | "untagged" | null;
  getsPings: boolean;
  phones: number;
}

export interface PushSendReport {
  phones: number;
  accepted: number;
  errors: string[];
}

export interface PhonePush {
  register(token: unknown, app?: unknown): boolean;
  unregister(token: unknown): void;
  tokens(): string[];
  pingedPhones(): number;
  status(token: string): PushStatus;
  send(notification: Notification): Promise<PushSendReport>;
  test(): Promise<PushSendReport>;
}

interface PushTicket {
  status?: string;
  id?: string;
  message?: string;
  details?: { error?: string };
}

interface PingContext {
  pushKind: string;
  botId?: string;
  threadId?: string;
  turnId?: string;
}

export function newPingId(): string {
  return randomBytes(6).toString("base64url");
}

export function tokenShape(value: unknown): string {
  if (value === undefined || value === null) return "no token";
  if (typeof value !== "string") return `a ${typeof value}, not text`;
  const prefix = /^([A-Za-z]{1,24})\[/.exec(value)?.[1];
  return `${value.length} characters${prefix ? `, starts ${prefix}[` : ""}${value.endsWith("]") ? "" : ", no closing ]"}`;
}

function pushApp(app: unknown): PushApp | undefined {
  return app === "later.dog" || app === "expo-go" ? app : undefined;
}

export function tokenTail(token: string): string {
  return `…${token.replace(/\]$/, "").slice(-6)}`;
}

function ticketError(ticket: PushTicket | undefined): string | null {
  if (!ticket) return "no answer for this phone";
  if (ticket.status === "ok") return null;
  return [ticket.details?.error, ticket.message].filter(Boolean).join(": ") || "unknown error";
}

function clip(text: string): string {
  const line = text.replace(/[\r\n]+/g, " ");
  return line.length > FIELD_CHARS ? `${line.slice(0, FIELD_CHARS - 1)}…` : line;
}

export function pushContentAvailable(notification: Pick<Notification, "botId" | "threadId">): boolean {
  return Boolean(notification.botId && notification.threadId);
}

export function createPhonePush(options: {
  dataDir: string;
  note: PushNote;
  fetcher?: typeof fetch;
  warn?: (message: string) => void;
  now?: () => Date;
  later?: (run: () => void, ms: number) => void;
  receiptDelayMs?: number;
  testReceiptDelayMs?: number;
  gatherMs?: number;
  pingId?: () => string;
}): PhonePush {
  const file = join(options.dataDir, "phone-push.json");
  const fetcher = options.fetcher ?? ((input: string | URL | Request, init?: RequestInit) => fetch(input, init));
  const warn = options.warn ?? ((message: string) => console.warn(message));
  const now = options.now ?? (() => new Date());
  const later = options.later ?? ((run: () => void, ms: number) => { setTimeout(run, ms).unref?.(); });
  const receiptDelayMs = options.receiptDelayMs ?? RECEIPT_DELAY_MS;
  const testReceiptDelayMs = options.testReceiptDelayMs ?? TEST_RECEIPT_DELAY_MS;
  const pingId = options.pingId ?? newPingId;
  const gate = createPushGate({ now: () => now().getTime(), later, gatherMs: options.gatherMs });
  const note = (kind: string, context: PingContext | null, fields: DiagnosticFields) => {
    const { botId, threadId, ...rest } = context ?? {};
    const clipped: DiagnosticFields = {};
    for (const [key, value] of Object.entries({ ...rest, ...fields })) {
      if (value !== undefined) clipped[key] = typeof value === "string" ? clip(value) : value;
    }
    options.note(kind, { ...(botId ? { botId } : {}), ...(threadId ? { threadId } : {}), fields: clipped });
  };
  const device = (fields: DiagnosticFields) => note(PUSH_DEVICE, null, fields);
  const valid = (list: unknown): string[] => Array.isArray(list)
    ? list.filter((token): token is string => typeof token === "string" && EXPO_PUSH_TOKEN.test(token)) : [];
  const load = (): { tokens: string[]; native: string[] } => {
    try {
      const saved = JSON.parse(readFileSync(file, "utf8")) as { tokens?: unknown; native?: unknown };
      return { tokens: valid(saved.tokens), native: valid(saved.native) };
    } catch {
      return { tokens: [], native: [] };
    }
  };
  const read = (): string[] => load().tokens;
  const pinged = ({ tokens, native }: { tokens: string[]; native: string[] }): string[] => native.filter((token) => tokens.includes(token));
  const confirmed = (): string[] => {
    const { tokens, native } = load();
    if (native.length && tokens.length !== native.length) write(native.filter((token) => tokens.includes(token)), native);
    return native.filter((token) => tokens.includes(token));
  };
  const write = (tokens: string[], native = load().native) => {
    const kept = native.filter((token) => tokens.includes(token));
    writeFileAtomic(file, `${JSON.stringify(kept.length ? { tokens, native: kept } : { tokens })}\n`, { mode: 0o600 });
  };
  const forget = (gone: string[], why: string) => {
    if (!gone.length) return;
    write(read().filter((token) => !gone.includes(token)));
    device({ action: "forgot", phones: gone.map(tokenTail).join(", "), why });
  };

  const checkReceipts = async (ids: Map<string, string>, context: PingContext): Promise<string[]> => {
    if (!ids.size) return [];
    let answer: { data?: Record<string, PushTicket> } | null;
    try {
      const response = await fetcher(EXPO_RECEIPTS_URL, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ ids: [...ids.keys()] }),
      });
      answer = (await response.json().catch(() => null)) as typeof answer;
      if (!response.ok || !answer?.data) {
        const error = `receipts: the push service answered ${response.status}`;
        warn(`[phone-push] ${error}`);
        note(PUSH_RECEIPT, context, { outcome: "lookup-failed", tickets: [...ids.keys()].join(" "), error });
        return [error];
      }
    } catch (error) {
      const why = `receipts: could not reach the push service: ${error instanceof Error ? error.message : String(error)}`;
      warn(`[phone-push] ${why}`);
      note(PUSH_RECEIPT, context, { outcome: "lookup-failed", tickets: [...ids.keys()].join(" "), error: why });
      return [why];
    }
    const errors: string[] = [];
    const gone: string[] = [];
    for (const [id, token] of ids) {
      const receipt = answer.data[id];
      if (!receipt) continue;
      const error = ticketError(receipt);
      if (!error) continue;
      errors.push(`${tokenTail(token)} ${error}`);
      warn(`[phone-push] receipt for ${tokenTail(token)}: ${error}`);
      note(PUSH_RECEIPT, context, { outcome: "refused", ticket: id, phone: tokenTail(token), error });
      if (receipt.details?.error === "DeviceNotRegistered") gone.push(token);
    }
    forget(gone, "the push service says the app is no longer on that phone");
    return errors;
  };

  const deliver = async (
    tokens: string[],
    message: (to: string) => Record<string, unknown>,
    context: PingContext,
    receipts: "later" | "wait",
  ): Promise<PushSendReport> => {
    const ping = pingId();
    const decided = (report: PushSendReport, tickets: string[]): PushSendReport => {
      const outcome = report.accepted === 0 ? "failed" : report.errors.length ? "partly-sent" : "sent";
      note(PUSH_DECISION, context, {
        outcome,
        ping,
        phones: report.phones,
        accepted: report.accepted,
        ...(tickets.length ? { tickets: tickets.join(" ") } : {}),
        ...(report.errors.length ? { error: report.errors.join("; ") } : {}),
      });
      return report;
    };
    let response: Response;
    try {
      response = await fetcher(EXPO_PUSH_URL, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify(tokens.map((to) => {
          const sent = message(to);
          return { ...sent, data: { ...(sent.data as Record<string, unknown>), ping } };
        })),
      });
    } catch (error) {
      const why = `could not reach the push service: ${error instanceof Error ? error.message : String(error)}`;
      warn(`[phone-push] ${context.pushKind}: ${why}`);
      return decided({ phones: tokens.length, accepted: 0, errors: [why] }, []);
    }
    const answer = (await response.json().catch(() => null)) as { data?: PushTicket[] } | null;
    if (!response.ok || !Array.isArray(answer?.data)) {
      const why = `the push service answered ${response.status}`;
      warn(`[phone-push] ${context.pushKind}: ${why}`);
      return decided({ phones: tokens.length, accepted: 0, errors: [why] }, []);
    }
    const errors: string[] = [];
    const ids = new Map<string, string>();
    const gone: string[] = [];
    tokens.forEach((token, index) => {
      const ticket = answer.data?.[index];
      const error = ticketError(ticket);
      if (error) {
        errors.push(`${tokenTail(token)} ${error}`);
        warn(`[phone-push] ${context.pushKind} to ${tokenTail(token)}: ${error}`);
        if (ticket?.details?.error === "DeviceNotRegistered") gone.push(token);
      } else if (ticket?.id) ids.set(ticket.id, token);
    });
    forget(gone, "the push service says the app is no longer on that phone");
    const report = decided({ phones: tokens.length, accepted: ids.size, errors }, [...ids.keys()]);
    if (receipts === "wait") {
      await new Promise<void>((resolve) => later(resolve, testReceiptDelayMs));
      const late = await checkReceipts(ids, context);
      return { ...report, accepted: Math.max(0, ids.size - late.length), errors: [...errors, ...late] };
    }
    if (ids.size) later(() => void checkReceipts(ids, context), receiptDelayMs);
    return report;
  };

  return {
    register(token, sentApp) {
      const app = pushApp(sentApp);
      const asked: DiagnosticFields = typeof sentApp === "string" && sentApp && !app ? { sentApp } : {};
      if (typeof token !== "string" || !EXPO_PUSH_TOKEN.test(token)) {
        device({ action: "register", kept: false, why: "not a push token", got: tokenShape(token), ...asked });
        return false;
      }
      const { tokens, native } = load();
      const others = tokens.filter((known) => known !== token);
      if (app === "expo-go") {
        if (others.length !== tokens.length) write(others, native);
        device({ action: "register", phone: tokenTail(token), app: "expo-go", kept: false });
        return false;
      }
      if (app !== "later.dog") {
        if (native.length) {
          device({ action: "register", phone: tokenTail(token), app: "untagged", kept: false, why: "the later.dog app is registered", ...asked });
          return false;
        }
        const repeat = tokens.includes(token);
        if (!repeat) write([...others, token].slice(-MAX_TOKENS), native);
        device({ action: "register", phone: tokenTail(token), app: "untagged", kept: true, ...(repeat ? { known: true } : {}), ...asked });
        return true;
      }
      const confirmed = [...native.filter((known) => known !== token), token];
      const dropped = others.filter((known) => !confirmed.includes(known));
      const repeat = native.includes(token) && tokens.includes(token) && !dropped.length;
      if (!repeat) write([...others.filter((known) => confirmed.includes(known)), token].slice(-MAX_TOKENS), confirmed);
      device({ action: "register", phone: tokenTail(token), app: "later.dog", kept: true, ...(repeat ? { known: true } : {}), ...(dropped.length ? { stoppedSendingTo: dropped.map(tokenTail).join(", ") } : {}) });
      return true;
    },
    unregister(token) {
      if (typeof token !== "string" || !EXPO_PUSH_TOKEN.test(token)) {
        device({ action: "unregister", kept: false, why: "not a push token", got: tokenShape(token) });
        return;
      }
      const tokens = read();
      if (tokens.includes(token)) write(tokens.filter((known) => known !== token));
      device({ action: "unregister", phone: tokenTail(token) });
    },
    tokens: read,
    pingedPhones: () => pinged(load()).length,
    status(token) {
      const saved = load();
      const phones = pinged(saved).length;
      if (!saved.tokens.includes(token)) return { registered: false, app: null, getsPings: false, phones };
      const app = saved.native.includes(token) ? "later.dog" : "untagged";
      return { registered: true, app, getsPings: app === "later.dog", phones };
    },
    send(notification) {
      const context: PingContext = {
        pushKind: notification.kind,
        botId: notification.botId,
        threadId: notification.threadId,
        ...(notification.turnId ? { turnId: notification.turnId } : {}),
      };
      const tokens = confirmed();
      if (!tokens.length) {
        const untagged = read().length;
        note(PUSH_DECISION, context, { outcome: "no-device", ...(untagged ? { why: `${untagged} saved token(s) never said they are the later.dog app` } : {}) });
        return Promise.resolve({ phones: 0, accepted: 0, errors: [] });
      }
      const sent: { report?: Promise<PushSendReport> } = {};
      const verdict = gate(notification, (ready) => {
        const urgent = URGENT.has(ready.kind);
        const chat = pushContentAvailable(ready);
        sent.report = deliver(tokens, (to) => ({
          to,
          title: ready.title,
          body: ready.body,
          sound: "default",
          data: { kind: ready.kind, botId: ready.botId, threadId: ready.threadId },
          ...(chat ? { _contentAvailable: true } : {}),
          ...(urgent ? { priority: "high", interruptionLevel: "time-sensitive" } : {}),
          ...(chat && replyable(ready.kind) ? { categoryId: REPLY_CATEGORY } : {}),
        }), context, "later");
      });
      if (sent.report) return sent.report;
      if (verdict === "repeat" || verdict === "joined") note(PUSH_DECISION, context, { outcome: "held", why: verdict === "repeat" ? "already pushed recently" : "folded into another dog's ping" });
      return Promise.resolve({ phones: tokens.length, accepted: 0, errors: [] });
    },
    async test() {
      const tokens = confirmed().length ? confirmed() : read();
      if (!tokens.length) {
        note(PUSH_DECISION, { pushKind: "test" }, { outcome: "no-device" });
        return { phones: 0, accepted: 0, errors: ["No phone is registered for pings."] };
      }
      return deliver(tokens, (to) => ({
        to,
        title: "Test ping",
        body: "Pings from your dogs reach this phone.",
        sound: "default",
        data: { kind: "test" },
      }), { pushKind: "test" }, "wait");
    },
  };
}

export const PHONE_PUSH_TEST_PATH = "/api/phone/push/test";

export async function phonePushRequest(
  method: string,
  readBody: () => Promise<unknown>,
  push: PhonePush,
  url?: URL,
): Promise<{ status: number; body: Record<string, unknown> }> {
  if (method === "GET") {
    const token = url?.searchParams.get("token") ?? "";
    if (!EXPO_PUSH_TOKEN.test(token)) return { status: 400, body: { error: "token must be an Expo push token" } };
    return { status: 200, body: { ...push.status(token) } };
  }
  if (method !== "POST" && method !== "DELETE") return { status: 405, body: { error: "method not allowed" } };
  const body = await readBody().catch(() => undefined);
  const field = (name: string): unknown => body && typeof body === "object" && name in body ? (body as Record<string, unknown>)[name] : undefined;
  const token = field("token");
  if (method === "DELETE") {
    push.unregister(token);
    if (typeof token !== "string" || !EXPO_PUSH_TOKEN.test(token)) return { status: 400, body: { error: "token must be an Expo push token" } };
    return { status: 200, body: { ok: true } };
  }
  push.register(token, field("app"));
  if (typeof token !== "string" || !EXPO_PUSH_TOKEN.test(token)) return { status: 400, body: { error: "token must be an Expo push token" } };
  return { status: 200, body: { ok: true, ...push.status(token) } };
}
