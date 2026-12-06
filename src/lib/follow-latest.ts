import { boxOf } from "@/lib/scroll-anchor";

export const OWN_SEND_PREFIX = "optimistic-";

const EDGE_SLACK_PX = 1;

export function sendBringsToLatest(previousNewestId: string | null, newestId: string | null): boolean {
  return newestId !== null && newestId !== previousNewestId && newestId.startsWith(OWN_SEND_PREFIX);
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

export const SEND_TOP_GAP_PX = 12;

export interface SendPlace {
  sentTop: number;
  contentBottom: number;
  viewport: number;
  inset: number;
}

export function sendScrollTop({ sentTop, inset }: Pick<SendPlace, "sentTop" | "inset">): number {
  const top = sentTop - inset - SEND_TOP_GAP_PX;
  return Number.isFinite(top) ? Math.max(0, Math.round(top)) : 0;
}

export function roomBelowSend(place: SendPlace): number {
  const room = sendScrollTop(place) + place.viewport - place.contentBottom;
  return Number.isFinite(room) ? Math.max(0, Math.round(room)) : 0;
}

export function sendOutgrown(place: SendPlace): boolean {
  return place.contentBottom - place.viewport > sendScrollTop(place) + EDGE_SLACK_PX;
}

export function passedSendTop(scrollTop: number, top: number | null): boolean {
  return top !== null && scrollTop > top + EDGE_SLACK_PX;
}

export function layoutTopOf(row: HTMLElement): number | null {
  for (const child of row.children) {
    const rect = child.getBoundingClientRect();
    if (rect.height <= 0) continue;
    const height = child instanceof HTMLElement ? child.offsetHeight : 0;
    return height > 0 ? rect.bottom - height : rect.top;
  }
  const rect = row.getBoundingClientRect();
  return rect.height > 0 ? rect.top : null;
}

export function rowWithId(transcript: HTMLElement | null, id: string): HTMLElement | null {
  const rows = transcript?.querySelectorAll<HTMLElement>("[data-mid]");
  if (!rows) return null;
  for (let index = rows.length - 1; index >= 0; index--) {
    if (rows[index]!.dataset.mid === id) return rows[index]!;
  }
  return null;
}

export function topInsetOf(scroller: HTMLElement): number {
  const padding = scroller.ownerDocument?.defaultView?.getComputedStyle?.(scroller).scrollPaddingTop;
  const inset = Number.parseFloat(padding ?? "");
  return Number.isFinite(inset) ? inset : 0;
}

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
