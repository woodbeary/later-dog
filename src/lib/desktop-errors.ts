import { api } from "@/lib/api";
import { appVersion } from "@/lib/app-links";

export const DESKTOP_ERROR_KIND = "desktop.error";
export const DESKTOP_ERRORS_PER_DAY = 20;
const REPORTS_KEY = "laterdog.desktop-errors.reports";
export const DIAGNOSTICS_REPORT_PATH = "/api/diagnostics/client";
const HARMLESS = [/ResizeObserver loop/i, /^Script error\.?$/i];
const QUIET_NAMES = new Set(["AbortError"]);

export type DesktopErrorWay = "error" | "rejection" | "render";

export interface DesktopErrorReport {
  source: "desktop";
  kind: typeof DESKTOP_ERROR_KIND;
  app: string;
  note: string;
  fields: Record<string, string | null>;
}

type ReportStorage = Pick<Storage, "getItem" | "setItem">;

function described(error: unknown): { name: string; message: string; stack?: string } {
  if (error instanceof Error) return { name: error.name || "Error", message: error.message, stack: error.stack };
  if (typeof error === "string") return { name: "Error", message: error };
  try {
    return { name: typeof error, message: JSON.stringify(error) ?? String(error) };
  } catch {
    return { name: typeof error, message: String(error) };
  }
}

export function firstFrame(stack: string | undefined): string | null {
  for (const line of stack?.split("\n").slice(1) ?? []) {
    const place = /\(?((?:[a-z-]+:\/\/[^/\s)]*)?\/[^\s)]*?):(\d+):(\d+)\)?\s*$/i.exec(line.trim());
    if (!place) continue;
    const path = place[1]!.replace(/^[a-z-]+:\/\/[^/]*/i, "").replace(/\?[^:]*$/, "");
    return `${path}:${place[2]}:${place[3]}`.slice(-160);
  }
  return null;
}

export function worthReporting(error: unknown): boolean {
  const { name, message } = described(error);
  return !QUIET_NAMES.has(name) && !HARMLESS.some((pattern) => pattern.test(message.trim()));
}

export function errorReport(error: unknown, way: DesktopErrorWay, place: string, app = appVersion()): DesktopErrorReport {
  const { name, message, stack } = described(error);
  return {
    source: "desktop",
    kind: DESKTOP_ERROR_KIND,
    app: app.slice(0, 80),
    note: `${name}: ${message}`.slice(0, 240),
    fields: { way, name: name.slice(0, 160), where: firstFrame(stack), place: place.slice(0, 160) },
  };
}

function dayOf(at: number): string {
  return new Date(at).toISOString().slice(0, 10);
}

function mayReport(stored: string | null, now: number, perDay: number): boolean {
  const [day, count] = (stored ?? "").split(":");
  return day !== dayOf(now) || Number(count) < perDay;
}

function countedReport(stored: string | null, now: number): string {
  const [day, count] = (stored ?? "").split(":");
  return `${dayOf(now)}:${day === dayOf(now) ? Number(count) + 1 : 1}`;
}

export function createDesktopErrorReporter({ storage, post, now = Date.now }: { storage: ReportStorage | null; post: (report: DesktopErrorReport) => Promise<unknown>; now?: () => number }) {
  const seen = new Set<string>();
  return (error: unknown, way: DesktopErrorWay, place: string): boolean => {
    if (!worthReporting(error)) return false;
    const report = errorReport(error, way, place);
    const key = `${report.note}|${report.fields.where ?? ""}`;
    if (seen.has(key)) return false;
    seen.add(key);
    const stored = storage?.getItem(REPORTS_KEY) ?? null;
    if (!mayReport(stored, now(), DESKTOP_ERRORS_PER_DAY)) return false;
    storage?.setItem(REPORTS_KEY, countedReport(stored, now()));
    void post(report).catch(() => {});
    return true;
  };
}

export function installDesktopErrorReports(target: Window = window): (error: unknown, way: DesktopErrorWay) => boolean {
  const report = createDesktopErrorReporter({
    storage: target.localStorage ?? null,
    post: (body) => api(DIAGNOSTICS_REPORT_PATH, { method: "POST", body: JSON.stringify(body), timeoutMs: 10_000, rideWake: false }),
  });
  const send = (error: unknown, way: DesktopErrorWay) => report(error, way, target.location.pathname);
  target.addEventListener("error", (event) => { send(event.error ?? event.message, "error"); });
  target.addEventListener("unhandledrejection", (event) => { send(event.reason, "rejection"); });
  return send;
}
