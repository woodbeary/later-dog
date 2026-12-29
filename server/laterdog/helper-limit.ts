import { randomUUID } from "node:crypto";

import { plainDuration } from "./handoff-budget.ts";

export const HELPER_LIMIT_MS = 4 * 60 * 60_000;
export const HELPER_STOP_WAIT_MS = 30_000;
export const HELPER_LIMIT_BACKSTOP_MS = 5 * 60_000;
const LONGEST_TIMER_MS = 2_147_483_647;
const LONGEST_NAME = 60;
export interface LimitedHelper {
  id: string;
  label: string;
  startedAt: number;
  running: boolean;
  stopped: boolean;
}

export interface HelperLimitHost {
  maxMs: number;
  waitMs: number;
  helpers(): LimitedHelper[];
  askToStop(id: string): void;
  stopped(label: string, id: string): void;
  wouldNotStop(label: string): void;
}

export function helperLimitMs(configured: string | undefined): number {
  return Math.min(LONGEST_TIMER_MS, Math.max(1_000, Number(configured) || HELPER_LIMIT_MS));
}

export function helperStopWaitMs(configured: string | undefined): number {
  return Math.min(LONGEST_TIMER_MS, Math.max(10, Number(configured) || HELPER_STOP_WAIT_MS));
}

export function stopHelperRequest(taskId: string): string {
  return `${JSON.stringify({ type: "control_request", request_id: `laterdog-stop-${randomUUID()}`, request: { subtype: "stop_task", task_id: taskId } })}\n`;
}

function named(label: string): string {
  const words = label.replace(/\s+/g, " ").trim();
  return words.length > LONGEST_NAME ? `${words.slice(0, LONGEST_NAME - 1).trimEnd()}…` : words;
}

export function helperStoppedAtLimitLine(label: string, maxMs: number): string {
  return `Stopped “${named(label)}” after ${plainDuration(maxMs)}, the longest one side job may run. The rest of the work carries on.`;
}

export const HELPER_LIMIT_RESTARTS = 2;

export function helperStoppedNote(label: string, maxMs: number, stops: number): string {
  const what = `A note from later.dog, not from the person: later.dog stopped the side job “${named(label)}” because it reached ${plainDuration(maxMs)}, the limit for one job. The person did not stop it or cancel the work, even where the engine says it was stopped by the user. A notice from the engine saying so may follow: it is about this same stop and needs no reply. The stopped job cannot be resumed.`;
  if (stops > HELPER_LIMIT_RESTARTS) return `${what} Jobs for this request have now reached that limit ${stops} times, so do not start this work again. Tell them what is done, what is left, and that it keeps running past the limit.`;
  return `${what} If their request still needs that work, start a new background job now to finish it from where it got to, without waiting to be asked. Keep what is already done, and split what is left so that each job ends well inside that limit. Do not start again something that is meant to run without ending, such as a server or a watcher. If the request no longer needs that work, tell them where it stands.`;
}

export function helperWouldNotStopLine(label: string, maxMs: number): string {
  return `“${named(label)}” ran past ${plainDuration(maxMs)}, the longest one side job may run, and would not stop, so the whole turn was stopped. Send a message to carry on.`;
}

export class HelperLimit {
  private due: ReturnType<typeof setTimeout> | null = null;
  private dueFor: string | null = null;
  private over = false;
  private readonly asked = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly host: HelperLimitHost;

  constructor(host: HelperLimitHost) {
    this.host = host;
  }

  check(): void {
    if (this.over) return;
    const helpers = this.host.helpers();
    for (const [id, wait] of this.asked) {
      const helper = helpers.find((candidate) => candidate.id === id);
      if (helper?.running) continue;
      clearTimeout(wait);
      this.asked.delete(id);
      if (helper?.stopped) this.host.stopped(helper.label, helper.id);
    }
    const next = helpers
      .filter((helper) => helper.running && !this.asked.has(helper.id))
      .sort((left, right) => left.startedAt - right.startedAt)[0];
    if (this.due && next?.id === this.dueFor) return;
    this.disarm();
    if (!next) return;
    this.dueFor = next.id;
    this.due = setTimeout(() => this.reached(next.id), Math.max(0, next.startedAt + this.host.maxMs - Date.now()));
    this.due.unref?.();
  }

  close(): void {
    this.disarm();
    for (const wait of this.asked.values()) clearTimeout(wait);
    this.asked.clear();
  }

  private reached(id: string): void {
    this.disarm();
    const helper = this.host.helpers().find((candidate) => candidate.id === id);
    if (helper?.running && Date.now() - helper.startedAt >= this.host.maxMs) {
      const wait = setTimeout(() => this.waited(id), this.host.waitMs);
      wait.unref?.();
      this.asked.set(id, wait);
      this.host.askToStop(id);
    }
    this.check();
  }

  private waited(id: string): void {
    const helper = this.host.helpers().find((candidate) => candidate.id === id);
    if (helper?.running) {
      this.over = true;
      this.close();
      this.host.wouldNotStop(helper.label);
      return;
    }
    this.check();
  }

  private disarm(): void {
    if (this.due) clearTimeout(this.due);
    this.due = null;
    this.dueFor = null;
  }
}
