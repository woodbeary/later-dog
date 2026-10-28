import { randomUUID } from "node:crypto";
import type { RelayedEvent } from "./mac-relay-events.ts";

export const MAC_RELAY_INSTANCE_ID = "mac-relay";
export const MAC_RELAY_PICKUP_MS = 10 * 60_000;
export const MAC_RELAY_SILENCE_MS = 5 * 60_000;
export const MAC_RELAY_STOP_GRACE_MS = 30_000;
export const MAC_RELAY_INBOX_WAIT_MS = 25_000;
export const MAC_RELAY_OFFLINE_RESULT = "This dog's Mac isn't relaying right now. Open later.dog Dev on that Mac.";
export const MAC_RELAY_SILENT_RESULT = "This dog's Mac stopped answering partway through. Open later.dog Dev on that Mac and send the message again.";

export type MacRelayJob = { id: string; botId: string; threadId: string; text: string; createdAt: number };
export type MacRelayAnswer = { behavior: "allow" | "deny" | "answer"; message?: string; always?: boolean };
export type MacRelayInboxItem =
  | { kind: "turn"; job: MacRelayJob }
  | { kind: "stop"; jobId: string; botId: string }
  | { kind: "steer"; jobId: string; botId: string; text: string }
  | { kind: "answer"; jobId: string; botId: string; requestId: string; answer: MacRelayAnswer };

export type MacRelayEnd = { kind: "done"; text?: string } | { kind: "stopped" };

type Pending = {
  job: MacRelayJob;
  onEvents: (events: RelayedEvent[]) => void;
  settle: (end: MacRelayEnd | Error) => void;
  timer: NodeJS.Timeout;
  stopping: boolean;
};

type Waiter = { botIds: ReadonlySet<string>; resolve: (items: MacRelayInboxItem[]) => void; timer: NodeJS.Timeout };

export class MacRelayQueue {
  private readonly queued = new Map<string, Pending[]>();
  private readonly leased = new Map<string, Pending>();
  private readonly controls = new Map<string, MacRelayInboxItem[]>();
  private readonly waiters = new Set<Waiter>();

  requestTurn(botId: string, threadId: string, text: string, onEvents: (events: RelayedEvent[]) => void = () => {}): Promise<MacRelayEnd> {
    return new Promise((resolve, reject) => {
      const job: MacRelayJob = { id: randomUUID(), botId, threadId, text, createdAt: Date.now() };
      const pending: Pending = {
        job,
        onEvents,
        settle: (end) => (end instanceof Error ? reject(end) : resolve(end)),
        timer: setTimeout(() => this.unclaimed(job.id), MAC_RELAY_PICKUP_MS),
        stopping: false,
      };
      const forBot = this.queued.get(botId) ?? [];
      forBot.push(pending);
      this.queued.set(botId, forBot);
      this.wake(botId);
    });
  }

  inbox(botIds: readonly string[], waitMs = 0, signal?: AbortSignal): Promise<MacRelayInboxItem[]> {
    const wanted = new Set(botIds);
    const ready = this.take(wanted);
    if (ready.length > 0 || waitMs <= 0 || signal?.aborted) return Promise.resolve(ready);
    return new Promise((resolve) => {
      const waiter: Waiter = {
        botIds: wanted,
        resolve: (items) => {
          clearTimeout(waiter.timer);
          this.waiters.delete(waiter);
          signal?.removeEventListener("abort", abandon);
          resolve(items);
        },
        timer: setTimeout(() => waiter.resolve([]), waitMs),
      };
      const abandon = () => waiter.resolve([]);
      signal?.addEventListener("abort", abandon, { once: true });
      this.waiters.add(waiter);
    });
  }

  pushEvents(jobId: string, events: RelayedEvent[]): boolean {
    const pending = this.leased.get(jobId);
    if (!pending) return false;
    if (!pending.stopping) this.rearm(pending, MAC_RELAY_SILENCE_MS, () => this.silent(jobId));
    if (events.length > 0) pending.onEvents(events);
    return true;
  }

  completeJob(jobId: string, text?: string): boolean {
    const pending = this.release(jobId);
    if (!pending) return false;
    pending.settle(pending.stopping ? { kind: "stopped" } : { kind: "done", ...(text ? { text } : {}) });
    return true;
  }

  failJob(jobId: string, message: string): boolean {
    const pending = this.release(jobId);
    if (!pending) return false;
    pending.settle(pending.stopping ? { kind: "stopped" } : new Error(message));
    return true;
  }

  stop(threadId: string): boolean {
    for (const [botId, list] of this.queued) {
      const at = list.findIndex((pending) => pending.job.threadId === threadId);
      if (at === -1) continue;
      const [pending] = list.splice(at, 1);
      if (list.length === 0) this.queued.delete(botId);
      clearTimeout(pending!.timer);
      pending!.settle({ kind: "stopped" });
      return true;
    }
    const pending = this.leasedFor(threadId);
    if (!pending) return false;
    if (!pending.stopping) {
      pending.stopping = true;
      this.rearm(pending, MAC_RELAY_STOP_GRACE_MS, () => this.completeJob(pending.job.id));
      this.control({ kind: "stop", jobId: pending.job.id, botId: pending.job.botId });
    }
    return true;
  }

  steer(threadId: string, text: string): boolean {
    const pending = this.leasedFor(threadId);
    if (!pending || pending.stopping) return false;
    this.control({ kind: "steer", jobId: pending.job.id, botId: pending.job.botId, text });
    return true;
  }

  answer(threadId: string, requestId: string, answer: MacRelayAnswer): boolean {
    const pending = this.leasedFor(threadId);
    if (!pending || pending.stopping) return false;
    this.control({ kind: "answer", jobId: pending.job.id, botId: pending.job.botId, requestId, answer });
    return true;
  }

  pendingCount(botId: string): number {
    return this.queued.get(botId)?.length ?? 0;
  }

  private take(botIds: ReadonlySet<string>): MacRelayInboxItem[] {
    const items: MacRelayInboxItem[] = [];
    for (const botId of botIds) {
      const controls = this.controls.get(botId);
      if (controls) {
        this.controls.delete(botId);
        items.push(...controls);
      }
      const forBot = this.queued.get(botId);
      if (!forBot?.length || [...this.leased.values()].some((pending) => pending.job.botId === botId)) continue;
      const pending = forBot.shift()!;
      if (forBot.length === 0) this.queued.delete(botId);
      this.leased.set(pending.job.id, pending);
      this.rearm(pending, MAC_RELAY_SILENCE_MS, () => this.silent(pending.job.id));
      items.push({ kind: "turn", job: pending.job });
    }
    return items;
  }

  private wake(botId: string) {
    for (const waiter of this.waiters) {
      if (!waiter.botIds.has(botId)) continue;
      const items = this.take(waiter.botIds);
      if (items.length > 0) waiter.resolve(items);
      return;
    }
  }

  private control(item: MacRelayInboxItem & { botId: string }) {
    const list = this.controls.get(item.botId) ?? [];
    list.push(item);
    this.controls.set(item.botId, list);
    this.wake(item.botId);
  }

  private leasedFor(threadId: string): Pending | undefined {
    return [...this.leased.values()].find((pending) => pending.job.threadId === threadId);
  }

  private rearm(pending: Pending, ms: number, onExpiry: () => void) {
    clearTimeout(pending.timer);
    pending.timer = setTimeout(onExpiry, ms);
  }

  private release(jobId: string): Pending | undefined {
    const pending = this.leased.get(jobId);
    if (!pending) return undefined;
    this.leased.delete(jobId);
    clearTimeout(pending.timer);
    this.controls.set(pending.job.botId, (this.controls.get(pending.job.botId) ?? []).filter((item) => item.kind === "turn" || item.jobId !== jobId));
    if (this.controls.get(pending.job.botId)?.length === 0) this.controls.delete(pending.job.botId);
    this.wake(pending.job.botId);
    return pending;
  }

  private unclaimed(jobId: string) {
    for (const [botId, list] of this.queued) {
      const at = list.findIndex((pending) => pending.job.id === jobId);
      if (at === -1) continue;
      const [pending] = list.splice(at, 1);
      if (list.length === 0) this.queued.delete(botId);
      pending!.settle(Object.assign(new Error(MAC_RELAY_OFFLINE_RESULT), { status: 409 }));
      return;
    }
  }

  private silent(jobId: string) {
    const pending = this.release(jobId);
    pending?.settle(Object.assign(new Error(MAC_RELAY_SILENT_RESULT), { status: 409 }));
  }
}
