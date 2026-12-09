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
}

export interface PushSendReport {
  phones: number;
  accepted: number;
  errors: string[];
}

export interface PhonePush {
  register(token: string, app?: PushApp): boolean;
  unregister(token: string): void;
  tokens(): string[];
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
}): PhonePush {
  const file = join(options.dataDir, "phone-push.json");
  const fetcher = options.fetcher ?? ((input: string | URL | Request, init?: RequestInit) => fetch(input, init));
  const warn = options.warn ?? ((message: string) => console.warn(message));
  const now = options.now ?? (() => new Date());
  const later = options.later ?? ((run: () => void, ms: number) => { setTimeout(run, ms).unref?.(); });
  const receiptDelayMs = options.receiptDelayMs ?? RECEIPT_DELAY_MS;
  const testReceiptDelayMs = options.testReceiptDelayMs ?? TEST_RECEIPT_DELAY_MS;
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
    const decided = (report: PushSendReport, tickets: string[]): PushSendReport => {
      const outcome = report.accepted === 0 ? "failed" : report.errors.length ? "partly-sent" : "sent";
      note(PUSH_DECISION, context, {
        outcome,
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
        body: JSON.stringify(tokens.map(message)),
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
    register(token, app) {
      if (!EXPO_PUSH_TOKEN.test(token)) {
        device({ action: "register", kept: false, why: "not a push token" });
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
          device({ action: "register", phone: tokenTail(token), app: "untagged", kept: false, why: "the later.dog app is registered" });
          return false;
        }
        write([...others, token].slice(-MAX_TOKENS), native);
        device({ action: "register", phone: tokenTail(token), app: "untagged", kept: true });
        return true;
      }
      const confirmed = [...native.filter((known) => known !== token), token];
      const dropped = others.filter((known) => !confirmed.includes(known));
      write([...others.filter((known) => confirmed.includes(known)), token].slice(-MAX_TOKENS), confirmed);
      device({ action: "register", phone: tokenTail(token), app: "later.dog", kept: true, ...(dropped.length ? { stoppedSendingTo: dropped.map(tokenTail).join(", ") } : {}) });
      return true;
    },
    unregister(token) {
      const tokens = read();
      if (tokens.includes(token)) write(tokens.filter((known) => known !== token));
      device({ action: "unregister", phone: tokenTail(token) });
    },
    tokens: read,
    status(token) {
      const { tokens, native } = load();
      if (!tokens.includes(token)) return { registered: false, app: null };
      return { registered: true, app: native.includes(token) ? "later.dog" : "untagged" };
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
  const body = await readBody();
  const token = body && typeof body === "object" && "token" in body ? (body as { token: unknown }).token : undefined;
  if (typeof token !== "string" || !EXPO_PUSH_TOKEN.test(token)) return { status: 400, body: { error: "token must be an Expo push token" } };
  const app = body && typeof body === "object" && "app" in body ? (body as { app: unknown }).app : undefined;
  if (method === "DELETE") {
    push.unregister(token);
    return { status: 200, body: { ok: true } };
  }
  push.register(token, app === "later.dog" || app === "expo-go" ? app : undefined);
  return { status: 200, body: { ok: true, ...push.status(token) } };
}
