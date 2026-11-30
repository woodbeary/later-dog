import type { EngineLink } from "./engine-remote.ts";

export const ENGINE_WAIT_NOTICE_MS = 2_000;
export const ENGINE_COMPUTER_RESOURCE = "engine-computer";

export type EngineWait = { waiting: true; place?: number } | { waiting: false; opened: boolean; waitedMs: number };

export interface EngineRoomWait {
  place: number;
  running?: number;
  cap?: number;
}

export const ordinal = (n: number): string => {
  const mod100 = n % 100, mod10 = n % 10;
  return `${n}${mod100 >= 11 && mod100 <= 13 ? "th" : mod10 === 1 ? "st" : mod10 === 2 ? "nd" : mod10 === 3 ? "rd" : "th"}`;
};

export function engineRoomText(wait: EngineRoomWait): string {
  if (wait.running === undefined || wait.cap === undefined) {
    return `Starting this chat's engine${wait.place > 1 ? `, one of ${wait.place} starting at once` : ""}. It answers as soon as it is up.`;
  }
  return `Waiting for a free engine — ${ordinal(wait.place)} in line, ${wait.running} of ${wait.cap} of this dog's chats busy. Starts automatically when one frees up.`;
}

export interface EngineLine {
  enter(onPlace: (place: number) => void): () => void;
  size(): number;
}

export function createEngineLine(): EngineLine {
  const waiting: Array<{ onPlace: (place: number) => void; place: number }> = [];
  const tell = () => waiting.forEach((one, index) => {
    if (one.place === index + 1) return;
    one.place = index + 1;
    one.onPlace(one.place);
  });
  return {
    enter(onPlace) {
      const one = { onPlace, place: 0 };
      waiting.push(one);
      tell();
      return () => {
        const at = waiting.indexOf(one);
        if (at < 0) return;
        waiting.splice(at, 1);
        tell();
      };
    },
    size: () => waiting.length,
  };
}

export const engineLine = createEngineLine();

export function announcePlaces(shown: Map<string, number>, waits: ReadonlyArray<EngineRoomWait & { threadId: string }>, say: (threadId: string, wait: EngineRoomWait) => void): void {
  const current = new Set<string>();
  for (const wait of waits) {
    current.add(wait.threadId);
    if (shown.get(wait.threadId) === wait.place) continue;
    shown.set(wait.threadId, wait.place);
    say(wait.threadId, wait);
  }
  for (const threadId of shown.keys()) if (!current.has(threadId)) shown.delete(threadId);
}

export function watchEngineOpening(link: EngineLink, onWait: (wait: EngineWait) => void, noticeAfterMs = ENGINE_WAIT_NOTICE_MS, now: () => number = Date.now, line: EngineLine = engineLine): void {
  if (!link.opening) return;
  const since = now();
  let announced = false;
  let settled = false;
  let leave: (() => void) | null = null;
  const notice = setTimeout(() => {
    if (settled) return;
    announced = true;
    leave = line.enter((place) => { if (!settled) onWait({ waiting: true, place }); });
  }, noticeAfterMs);
  notice.unref?.();
  const settle = (opened: boolean) => {
    if (settled) return;
    settled = true;
    clearTimeout(notice);
    link.off("open", onOpen);
    link.off("close", onClose);
    leave?.();
    if (announced) onWait({ waiting: false, opened, waitedMs: Math.max(0, now() - since) });
  };
  const onOpen = () => settle(true);
  const onClose = () => settle(false);
  link.once("open", onOpen);
  link.once("close", onClose);
}

export type EngineWaitEvent =
  | { type: "turn.wait_started"; resource: string; position?: number }
  | { type: "turn.wait_ended"; resource: string; waitedMs: number; outcome: "acquired" | "gave_up" };

export function engineWaitEvent(wait: EngineWait): EngineWaitEvent {
  return wait.waiting
    ? { type: "turn.wait_started", resource: ENGINE_COMPUTER_RESOURCE, ...(wait.place ? { position: wait.place } : {}) }
    : { type: "turn.wait_ended", resource: ENGINE_COMPUTER_RESOURCE, waitedMs: wait.waitedMs, outcome: wait.opened ? "acquired" : "gave_up" };
}
