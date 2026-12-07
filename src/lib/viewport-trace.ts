import { api } from "@/lib/api";
import { appVersion } from "@/lib/app-links";

export const VIEWPORT_TRACE_SIZE = 300;
export const LANDING_SLACK_PX = 2;
export const LANDING_CHECK_MS = 900;
export const LANDING_REPORTS_PER_DAY = 10;
export const DIAGNOSTICS_REPORT_PATH = "/api/diagnostics/client";
const REPORTS_KEY = "laterdog.viewport-trace.reports";
const NAME = /^[a-z][a-z0-9-]*(\.[a-z0-9-]+){0,4}$/;

export type TraceValue = string | number | boolean | null;
export type TraceFields = Record<string, TraceValue>;

export interface TraceEvent {
  t: number;
  e: string;
  f?: TraceFields;
}

export interface LandingCheck {
  held: boolean;
  scrollTop: number;
  expectedTop: number | null;
}

export type LandingTrouble = "off-place" | "row-missing";

export interface LandingReport {
  source: "desktop";
  kind: "chat.send-landing";
  app: string;
  threadId: string;
  note: string;
  fields: TraceFields;
  events: TraceEvent[];
}

function plain(fields: TraceFields | undefined): TraceFields | undefined {
  if (!fields) return undefined;
  const kept: TraceFields = {};
  for (const [name, value] of Object.entries(fields).slice(0, 24)) {
    if (!/^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(name)) continue;
    if (typeof value === "number") kept[name] = Number.isFinite(value) ? Math.round(value * 10) / 10 : null;
    else if (typeof value === "string") kept[name] = value.slice(0, 160);
    else kept[name] = value;
  }
  return kept;
}

export class ViewportTrace {
  private events: TraceEvent[] = [];
  private startedAt: number;
  private readonly size: number;
  private readonly now: () => number;

  constructor(size = VIEWPORT_TRACE_SIZE, now: () => number = () => performance.now()) {
    this.size = size;
    this.now = now;
    this.startedAt = now();
  }

  start(): void {
    this.events = [];
    this.startedAt = this.now();
  }

  note(name: string, fields?: TraceFields): void {
    if (!NAME.test(name)) return;
    const t = Math.min(86_400_000, Math.max(0, Math.round(this.now() - this.startedAt)));
    const f = plain(fields);
    this.events.push(f ? { t, e: name, f } : { t, e: name });
    if (this.events.length > this.size) this.events.splice(0, this.events.length - this.size);
  }

  recent(): TraceEvent[] {
    return this.events.slice();
  }
}

export function landingTrouble({ held, scrollTop, expectedTop }: LandingCheck): number | null {
  if (!held || expectedTop === null) return null;
  const off = Math.round(scrollTop - expectedTop);
  return Math.abs(off) > LANDING_SLACK_PX ? off : null;
}

export function landingReport(trouble: LandingTrouble, threadId: string, fields: TraceFields, events: TraceEvent[], app = appVersion()): LandingReport {
  const note = trouble === "row-missing"
    ? "The sent message's row never appeared, so the chat could not hold it."
    : `The held message ended ${Math.abs(Number(fields.off ?? 0))} px ${Number(fields.off ?? 0) > 0 ? "above" : "below"} its place.`;
  return { source: "desktop", kind: "chat.send-landing", app: app.slice(0, 80), threadId: threadId.slice(0, 80), note, fields: plain({ trouble, ...fields }) ?? {}, events: events.slice(-400) };
}

function dayOf(at: number): string {
  return new Date(at).toISOString().slice(0, 10);
}

export function mayReport(stored: string | null, now: number, perDay = LANDING_REPORTS_PER_DAY): boolean {
  const [day, count] = (stored ?? "").split(":");
  return day !== dayOf(now) || Number(count) < perDay;
}

export function countedReport(stored: string | null, now: number): string {
  const [day, count] = (stored ?? "").split(":");
  return `${dayOf(now)}:${day === dayOf(now) ? Number(count) + 1 : 1}`;
}

export async function sendLandingReport(report: LandingReport, now = Date.now(), storage: Pick<Storage, "getItem" | "setItem"> | null = globalThis.localStorage ?? null): Promise<boolean> {
  const stored = storage?.getItem(REPORTS_KEY) ?? null;
  if (!mayReport(stored, now)) return false;
  storage?.setItem(REPORTS_KEY, countedReport(stored, now));
  try {
    await api(DIAGNOSTICS_REPORT_PATH, { method: "POST", body: JSON.stringify(report), timeoutMs: 10_000, rideWake: false });
    return true;
  } catch {
    return false;
  }
}
