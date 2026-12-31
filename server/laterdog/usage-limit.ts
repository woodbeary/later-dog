import { MODEL_CREDITS } from "./account-limits.ts";

export interface UsageLimit {
  resetsAt?: string;
  kind?: string;
  scope?: "model";
}

type Frame = Record<string, unknown>;

const LIMIT_WORDS = /\b(?:hit|reached) your (?:(?:5-hour|session|weekly|daily|monthly|opus|sonnet|haiku|fable|usage) )?limit\b|\b(?:usage|5-hour|session|weekly|daily|monthly) limit reached\b/i;
const LIMIT_KIND_WORDS = /\b(?:hit|reached) your (5-hour|session|weekly|daily|monthly|opus|sonnet|haiku|fable|usage) limit\b/i;
const RATE_LIMIT_KINDS: Record<string, string> = {
  five_hour: "session",
  seven_day: "weekly",
  seven_day_opus: "opus",
  seven_day_sonnet: "sonnet",
};
const MAX_AHEAD_MS = 40 * 24 * 60 * 60 * 1000;
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

function record(value: unknown): Frame | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Frame : undefined;
}

function rateLimitInfo(frame: Frame): Frame | undefined {
  const message = record(frame.message);
  const params = record(frame.api_error_params) ?? record(message?.api_error_params);
  return record(params?.rate_limit_info) ?? record(frame.rate_limit_info) ?? record(message?.rate_limit_info);
}

export function resetInstant(value: unknown, now: number): string | undefined {
  let at: number | undefined;
  if (typeof value === "number" && Number.isFinite(value)) at = value;
  else if (typeof value === "string" && value.trim()) {
    const text = value.trim();
    at = /^\d+(?:\.\d+)?$/.test(text) ? Number(text) : Date.parse(text);
  }
  if (at === undefined || !Number.isFinite(at)) return undefined;
  if (Math.abs(at) < 1e11) at *= 1000;
  if (at < now - 60_000 || at > now + MAX_AHEAD_MS) return undefined;
  return new Date(Math.round(at)).toISOString();
}

function kindOf(type: unknown): string | undefined {
  if (typeof type !== "string" || !/^[a-z][a-z0-9_]{0,39}$/i.test(type)) return undefined;
  return RATE_LIMIT_KINDS[type] ?? type.toLowerCase();
}

export function rejectedRateLimit(info: unknown, now: number = Date.now()): UsageLimit | null {
  const fields = record(info);
  if (!fields || fields.status !== "rejected") return null;
  const resetsAt = resetInstant(fields.resetsAt, now);
  const kind = kindOf(fields.rateLimitType);
  return { ...(resetsAt ? { resetsAt } : {}), ...(kind ? { kind } : {}) };
}

function zoneOrLocal(zone: string | undefined, fallback?: string): string {
  for (const candidate of [zone, fallback]) {
    if (!candidate) continue;
    try {
      new Intl.DateTimeFormat("en-US", { timeZone: candidate });
      return candidate;
    } catch {}
  }
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

function wallClock(zone: string, at: number) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric",
    hour: "numeric", minute: "numeric", second: "numeric",
  }).formatToParts(new Date(at));
  const field = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find((part) => part.type === type)?.value ?? 0);
  return { year: field("year"), month: field("month") - 1, day: field("day"), hour: field("hour") % 24, minute: field("minute"), second: field("second") };
}

function zonedInstant(zone: string, year: number, month: number, day: number, hour: number, minute: number): number {
  const asUtc = Date.UTC(year, month, day, hour, minute);
  const offset = (at: number) => {
    const wall = wallClock(zone, at);
    return Date.UTC(wall.year, wall.month, wall.day, wall.hour, wall.minute, wall.second) - Math.floor(at / 1000) * 1000;
  };
  const first = asUtc - offset(asUtc);
  return asUtc - offset(first);
}

export function nextMidnightIn(zone: string, now: number = Date.now()): string | undefined {
  const tz = zoneOrLocal(zone);
  const today = wallClock(tz, now);
  return resetInstant(zonedInstant(tz, today.year, today.month, today.day + 1, 0, 0), now);
}

const RESET_WORDS = /(?:\bresets?\s+(?:at\s+|on\s+)?|\btry again (?:at|on)\s+)(?:(?<month>jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s+(?<day>\d{1,2})(?:st|nd|rd|th)?,?\s+(?:\d{4},?\s+)?(?:at\s+)?)?(?<hour>\d{1,2})(?::(?<minute>\d{2}))?\s*(?<meridiem>am|pm)\b(?:\s*\((?<zone>[^)\n]{1,64})\))?/i;

export function parseResetWords(text: string, now: number = Date.now(), defaultZone?: string): string | undefined {
  const match = RESET_WORDS.exec(text);
  if (!match?.groups) return undefined;
  const { month, day, hour, minute, meridiem, zone } = match.groups;
  const clock = Number(hour);
  const minutes = minute ? Number(minute) : 0;
  if (clock < 1 || clock > 12 || minutes > 59) return undefined;
  const hours = (clock % 12) + (meridiem!.toLowerCase() === "pm" ? 12 : 0);
  const tz = zoneOrLocal(zone?.trim(), defaultZone?.trim());
  const today = wallClock(tz, now);
  let at: number;
  if (month) {
    const monthIndex = MONTHS.indexOf(month.slice(0, 3).toLowerCase());
    const date = Number(day);
    if (monthIndex < 0 || date < 1 || date > 31) return undefined;
    at = zonedInstant(tz, today.year, monthIndex, date, hours, minutes);
    if (at < now - 24 * 60 * 60 * 1000) at = zonedInstant(tz, today.year + 1, monthIndex, date, hours, minutes);
  } else {
    at = zonedInstant(tz, today.year, today.month, today.day, hours, minutes);
    if (at <= now) at = zonedInstant(tz, today.year, today.month, today.day + 1, hours, minutes);
  }
  return resetInstant(at, now);
}

export function limitKindFromWords(text: string): string | undefined {
  const named = LIMIT_KIND_WORDS.exec(text)?.[1]?.toLowerCase();
  return named === "5-hour" ? "session" : named;
}

export function claudeModelAnswered(frame: { error?: unknown; is_api_error_message?: unknown; message?: unknown }): boolean {
  if (frame.is_api_error_message === true || typeof frame.error === "string") return false;
  const message = record(frame.message);
  return Boolean(message) && message!.model !== "<synthetic>";
}

export function claudeUsageLimit(
  frame: { error?: unknown; is_api_error_message?: unknown; [key: string]: unknown },
  text: string,
  now: number = Date.now(),
  event?: UsageLimit,
): UsageLimit | null {
  if (frame.is_api_error_message !== true && typeof frame.error !== "string") return null;
  const message = record(frame.message);
  const apiError = frame.api_error ?? message?.api_error;
  const info = rateLimitInfo(frame);
  const credits = apiError === "model_requires_usage_credits";
  const structured = apiError === "usage_limit_reached" || credits || (frame.error === "rate_limit" && record(info)?.status === "rejected");
  if (!structured && !LIMIT_WORDS.test(text)) return null;
  const reported = rejectedRateLimit(info ? { ...info, status: "rejected" } : undefined, now);
  const legacy = /usage limit reached\|(\d{9,13})/i.exec(text)?.[1];
  const resetsAt = reported?.resetsAt ?? (legacy ? resetInstant(Number(legacy), now) : undefined) ??
    parseResetWords(text, now) ?? event?.resetsAt;
  const kind = reported?.kind ?? (credits ? MODEL_CREDITS : undefined) ?? limitKindFromWords(text) ?? event?.kind;
  return { ...(resetsAt ? { resetsAt } : {}), ...(kind ? { kind } : {}) };
}

export interface CodexRateLimitWindow { usedPercent?: number | null; windowDurationMins?: number | null; resetsAt?: number | null }
export interface CodexRateLimits { primary?: CodexRateLimitWindow | null; secondary?: CodexRateLimitWindow | null }

const CODEX_LIMIT_WORDS = /\byou['’]?ve hit your usage limit\b|usage_limit_(?:reached|exceeded)\b/i;
const RETRY_IN = /\btry again in\s+((?:\d+\s*(?:days?|hours?|hrs?|minutes?|mins?)[\s,]*(?:and\s+)?)+)/i;
const WINDOW_MATCH_TOLERANCE_MS = 120_000;
const NEAR_FULL_PERCENT = 95;

function retryInWords(text: string, now: number): string | undefined {
  const words = RETRY_IN.exec(text)?.[1];
  if (!words) return undefined;
  let ms = 0;
  for (const [, count, unit] of words.matchAll(/(\d+)\s*(d|h|m)/gi)) {
    ms += Number(count) * (unit!.toLowerCase() === "d" ? 86_400_000 : unit!.toLowerCase() === "h" ? 3_600_000 : 60_000);
  }
  return ms > 0 ? resetInstant(now + ms, now) : undefined;
}

function codexWindowKind(minutes: number | null | undefined): string | undefined {
  if (typeof minutes !== "number" || !Number.isFinite(minutes)) return undefined;
  return minutes <= 6 * 60 ? "session" : minutes >= 6 * 24 * 60 ? "weekly" : undefined;
}

export function saysUsageLimit(text: string): boolean {
  return LIMIT_WORDS.test(text) || CODEX_LIMIT_WORDS.test(text);
}

export function codexUsageLimit(
  error: { message?: unknown; codexErrorInfo?: unknown },
  windows?: CodexRateLimits,
  now: number = Date.now(),
  defaultZone?: string,
): UsageLimit | null {
  const text = typeof error.message === "string" ? error.message : "";
  if (error.codexErrorInfo !== "usageLimitExceeded" && !CODEX_LIMIT_WORDS.test(text)) return null;
  const candidates = [windows?.primary, windows?.secondary].flatMap((window) => {
    if (!window) return [];
    const resetsAt = resetInstant(window.resetsAt, now);
    return resetsAt ? [{ resetsAt, usedPercent: window.usedPercent ?? 0, kind: codexWindowKind(window.windowDurationMins) }] : [];
  });
  const binding = candidates
    .filter((window) => window.usedPercent >= 99.5)
    .sort((a, b) => a.resetsAt.localeCompare(b.resetsAt))
    .at(-1);
  const spoken = parseResetWords(text, now, defaultZone) ?? retryInWords(text, now);
  const matched = !binding && spoken
    ? candidates.find((window) => window.usedPercent >= NEAR_FULL_PERCENT && Math.abs(Date.parse(window.resetsAt) - Date.parse(spoken)) <= WINDOW_MATCH_TOLERANCE_MS)
    : undefined;
  const resetsAt = binding?.resetsAt ?? matched?.resetsAt ?? spoken;
  const kind = binding?.kind ?? matched?.kind;
  return { ...(resetsAt ? { resetsAt } : {}), ...(kind ? { kind } : {}) };
}
