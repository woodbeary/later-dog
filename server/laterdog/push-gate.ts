import type { Notification } from "../../shared/notification.ts";

export const APPROVAL_REPEAT_MS = 30 * 60_000;
export const PROMPT_REPEAT_MS = 10 * 60_000;
export const PROMPT_GATHER_MS = 5_000;

export function joinNames(names: string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

export type GateVerdict = "now" | "gathering" | "joined" | "repeat";

export function createPushGate(options: {
  now?: () => number;
  later?: (run: () => void, ms: number) => void;
  gatherMs?: number;
} = {}) {
  const now = options.now ?? Date.now;
  const later = options.later ?? ((run: () => void, ms: number) => { setTimeout(run, ms).unref?.(); });
  const gatherMs = options.gatherMs ?? PROMPT_GATHER_MS;
  const seen = new Map<string, number>();
  const gathering = new Map<string, { first: Notification; names: string[] }>();

  const fresh = (key: string, ttl: number): boolean => {
    const at = seen.get(key);
    if (at !== undefined && now() - at < ttl) return false;
    seen.set(key, now());
    if (seen.size > 500) for (const [k, t] of seen) if (now() - t > APPROVAL_REPEAT_MS) seen.delete(k);
    return true;
  };

  return (notification: Notification, emit: (notification: Notification) => void): GateVerdict => {
    if (notification.kind === "approval") {
      const key = `approval|${notification.botId}|${notification.requestId ?? `${notification.threadId}|${notification.body}`}`;
      if (!fresh(key, APPROVAL_REPEAT_MS)) return "repeat";
      emit(notification);
      return "now";
    }
    const prompt = notification.promptKey;
    if (notification.kind !== "takeover" || !prompt) {
      emit(notification);
      return "now";
    }
    const open = gathering.get(prompt);
    if (open) {
      if (!open.names.includes(notification.botName)) open.names.push(notification.botName);
      return "joined";
    }
    if (!fresh(`prompt|${prompt}`, PROMPT_REPEAT_MS)) return "repeat";
    const batch = { first: notification, names: [notification.botName] };
    gathering.set(prompt, batch);
    later(() => {
      gathering.delete(prompt);
      const { first, names } = batch;
      if (names.length === 1) {
        emit(first);
        return;
      }
      emit({ ...first, title: `${joinNames(names)} need your hands`, body: `${first.body} ${joinNames(names)} are waiting on it.` });
    }, gatherMs);
    return "gathering";
  };
}

const HELPER_QUIET_KINDS: ReadonlySet<Notification["kind"]> = new Set(["done", "plan-done", "delegation-settled", "turn-failed", "incident", "routine-failed", "routine-deferred"]);

export type NotPushedWhy = "full-access-approval" | "helper-dog";

export function whyNotPushed(notification: Notification, state: { fullAccess: boolean; helper: boolean }): NotPushedWhy | null {
  if (notification.kind === "approval" && !notification.mustAsk && state.fullAccess) return "full-access-approval";
  if (state.helper && HELPER_QUIET_KINDS.has(notification.kind)) return "helper-dog";
  return null;
}
