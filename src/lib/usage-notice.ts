import type { PlanProvider, PlanWindow } from "@/components/PlanUsage";

export const USAGE_NOTICE_FROM = 75;
export const USAGE_NOTICE_HIGH = 90;
export const USAGE_NOTICE_DISMISSED_KEY = "laterdog-usage-notice-dismissed";
export const SAME_WINDOW_MS = 60 * 60 * 1000;
const KEEP = 50;

export type UsageNoticeWindow = "weekly" | "fiveHour";
export type UsageNoticeLevel = "most" | "almost";

export interface UsageNotice {
  key: string;
  window: UsageNoticeWindow;
  level: UsageNoticeLevel;
  resetsAt: string | null;
}

const used = (window: PlanWindow | undefined): number | null =>
  window?.available && typeof window.usedPercent === "number" && Number.isFinite(window.usedPercent) ? window.usedPercent : null;

export function usageNoticeFor(provider: PlanProvider | undefined): UsageNotice | null {
  if (!provider?.ok) return null;
  const weekly = used(provider.weekly);
  const fiveHour = used(provider.fiveHour);
  const window: UsageNoticeWindow | null = weekly === null && fiveHour === null ? null
    : fiveHour !== null && (weekly === null || fiveHour > weekly) ? "fiveHour" : "weekly";
  if (!window) return null;
  const percent = (window === "weekly" ? weekly : fiveHour)!;
  if (percent < USAGE_NOTICE_FROM || percent >= 100) return null;
  const level: UsageNoticeLevel = percent >= USAGE_NOTICE_HIGH ? "almost" : "most";
  const resetsAt = (window === "weekly" ? provider.weekly : provider.fiveHour).resetsAt ?? null;
  return { key: `${provider.id}:${window}:${level}`, window, level, resetsAt };
}

export function resetClock(resetsAt: string, locale?: string): string {
  const at = new Date(resetsAt);
  return new Intl.DateTimeFormat(locale, at.getMinutes() === 0 ? { hour: "numeric" } : { hour: "numeric", minute: "2-digit" }).format(at);
}

function storage(): Storage | undefined {
  try {
    return typeof localStorage === "undefined" ? undefined : localStorage;
  } catch {
    return undefined;
  }
}

export interface UsageNoticeDismissal {
  key: string;
  resetsAt: number | null;
}

const resetTime = (resetsAt: string | null | undefined): number | null => {
  const at = resetsAt ? Date.parse(resetsAt) : Number.NaN;
  return Number.isFinite(at) ? at : null;
};

export function dismissalOf(notice: UsageNotice): UsageNoticeDismissal {
  return { key: notice.key, resetsAt: resetTime(notice.resetsAt) };
}

export function dismissalCovers(dismissal: UsageNoticeDismissal, notice: UsageNotice): boolean {
  const reset = resetTime(notice.resetsAt);
  if (dismissal.key !== notice.key) return false;
  if (dismissal.resetsAt === null || reset === null) return dismissal.resetsAt === reset;
  return reset <= dismissal.resetsAt + SAME_WINDOW_MS;
}

function earlierKey(value: string): UsageNoticeDismissal[] {
  const parts = value.split(":");
  if (parts.length < 4) return [];
  return [{ key: parts.slice(0, 3).join(":"), resetsAt: resetTime(parts.slice(3).join(":")) }];
}

function storedEntry(entry: unknown): UsageNoticeDismissal[] {
  if (!entry || typeof entry !== "object") return [];
  const { key, resetsAt } = entry as Record<string, unknown>;
  if (typeof key !== "string") return [];
  return [{ key, resetsAt: typeof resetsAt === "number" && Number.isFinite(resetsAt) ? resetsAt : null }];
}

export function usageNoticeDismissals(): UsageNoticeDismissal[] {
  const raw = storage()?.getItem(USAGE_NOTICE_DISMISSED_KEY);
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.flatMap(storedEntry).slice(-KEEP) : [];
  } catch {
    return earlierKey(raw);
  }
}

export function usageNoticeDismissed(notice: UsageNotice): boolean {
  return usageNoticeDismissals().some((dismissal) => dismissalCovers(dismissal, notice));
}

export function dismissUsageNotice(notice: UsageNotice): void {
  const dismissal = dismissalOf(notice);
  const next = [...usageNoticeDismissals().filter((earlier) => earlier.key !== dismissal.key), dismissal].slice(-KEEP);
  try {
    storage()?.setItem(USAGE_NOTICE_DISMISSED_KEY, JSON.stringify(next));
  } catch {
    return;
  }
}
