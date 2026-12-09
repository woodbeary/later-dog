import { useEffect, useState } from "react";

import type { Message } from "@/state/store";
import { OPTIMISTIC_PREFIX } from "./dog-status";

export const SENT_GRACE_MS = 6_000;

export interface SentMark {
  readonly sendId: string;
  readonly at: number;
}

export function sentMark(previous: SentMark | null, newest: Message | undefined): SentMark | null {
  if (newest?.role !== "user" || newest.kind !== "text" || !newest.sendId || newest.held) return null;
  if (previous?.sendId === newest.sendId) return previous;
  return newest.id.startsWith(OPTIMISTIC_PREFIX) ? { sendId: newest.sendId, at: newest.at } : null;
}

export function useJustSent(newest: Message | undefined, busy: boolean): boolean {
  const [mark, setMark] = useState<SentMark | null>(null);
  const next = sentMark(mark, newest);
  if (next !== mark) setMark(next);
  const [spent, setSpent] = useState<SentMark | null>(null);
  useEffect(() => {
    if (!next) return;
    if (busy) {
      setSpent(next);
      return;
    }
    const timer = setTimeout(() => setSpent(next), Math.max(0, next.at + SENT_GRACE_MS - Date.now()));
    return () => clearTimeout(timer);
  }, [next, busy]);
  return next !== null && spent !== next && !busy;
}
