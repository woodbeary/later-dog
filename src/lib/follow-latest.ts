import { boxOf } from "@/lib/scroll-anchor";

export const OWN_SEND_PREFIX = "optimistic-";

const EDGE_SLACK_PX = 1;

export const FAR_FROM_LATEST_PX = 480;

export function isNewOwnSend(previousNewestId: string | null, newestId: string | null): boolean {
  return newestId !== null && newestId !== previousNewestId && newestId.startsWith(OWN_SEND_PREFIX);
}

export function sentFromFarAbove(sentId: string, lastDrawn: NewestRow | null, visibleBottom: number): boolean {
  return lastDrawn?.id !== sentId || lastDrawn.top - visibleBottom > FAR_FROM_LATEST_PX;
}

export interface NewestRow {
  id: string;
  top: number;
  own: boolean;
}

export interface NewestRowSeen {
  key: string;
  id: string | null;
  holdable: boolean;
}

export type FollowStep =
  | { following: true; seen: NewestRowSeen }
  | { following: false; top: number; seen: NewestRowSeen };

export function nextFollowStep({
  key,
  bottom,
  scrollTop,
  inset,
  row,
  seen,
}: {
  key: string;
  bottom: number;
  scrollTop: number;
  inset: number;
  row: NewestRow | null;
  seen: NewestRowSeen | null;
}): FollowStep {
  if (!row) return { following: true, seen: { key, id: null, holdable: false } };
  const edge = row.top - inset;
  const known = seen?.key === key ? seen : null;
  const startInView = edge >= scrollTop - EDGE_SLACK_PX;
  const holdable = !row.own && known !== null && (known.id === row.id ? known.holdable : startInView);
  if (holdable && bottom > edge + EDGE_SLACK_PX) {
    return { following: false, top: Math.max(0, edge), seen: { key, id: row.id, holdable: false } };
  }
  return { following: true, seen: { key, id: row.id, holdable: edge >= bottom - EDGE_SLACK_PX } };
}

function paddingPx(element: HTMLElement | null, side: "scrollPaddingTop" | "paddingBottom"): number {
  const padding = element?.ownerDocument?.defaultView?.getComputedStyle?.(element)[side];
  const px = Number.parseFloat(padding ?? "");
  return Number.isFinite(px) ? px : 0;
}

export const topInsetOf = (scroller: HTMLElement): number => paddingPx(scroller, "scrollPaddingTop");

export const endPadOf = (transcript: HTMLElement | null): number => paddingPx(transcript, "paddingBottom");

export function newestRowOf(
  scroller: HTMLElement,
  transcript: HTMLElement | null,
  messages: readonly { id: string; role?: string }[],
): NewestRow | null {
  const rows = transcript?.querySelectorAll<HTMLElement>("[data-mid]");
  const row = rows?.[rows.length - 1];
  const id = row?.dataset.mid;
  if (!row || !id) return null;
  const box = boxOf(row);
  if (!box) return null;
  let own = false;
  for (let index = messages.length - 1; index >= 0; index--) {
    if (messages[index]!.id !== id) continue;
    own = messages[index]!.role === "user";
    break;
  }
  return { id, top: box.top - scroller.getBoundingClientRect().top + scroller.scrollTop, own };
}
