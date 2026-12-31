import { useEffect, type RefObject } from "react";

export const ANCHOR_EPSILON = 0.5;

export function anchorShift(previousOffset: number, nextOffset: number): number {
  const delta = nextOffset - previousOffset;
  return Math.abs(delta) < ANCHOR_EPSILON ? 0 : delta;
}

interface Place {
  id: string;
  members: readonly string[];
}

interface Anchor extends Place {
  offset: number;
}

export function boxOf(row: HTMLElement): DOMRect | null {
  for (const child of row.children) {
    const rect = child.getBoundingClientRect();
    if (rect.height > 0) return rect;
  }
  const rect = row.getBoundingClientRect();
  return rect.height > 0 ? rect : null;
}

const rowsOf = (scroller: HTMLElement): HTMLElement[] => [...scroller.querySelectorAll<HTMLElement>("[data-mid]")];

const membersOf = (row: HTMLElement): string[] => row.dataset.members?.split(" ") ?? [];

const placeOf = (row: HTMLElement): Place => ({ id: row.dataset.mid ?? "", members: membersOf(row) });

function standingFor(rows: readonly HTMLElement[], { id, members }: Place): HTMLElement | undefined {
  const named = (wanted: string) => rows.find((row) => row.dataset.mid === wanted);
  const holding = (wanted: string) => rows.find((row) => membersOf(row).includes(wanted));
  const same = named(id);
  if (same) return same;
  if (!members.length) return holding(id);
  for (const member of members) {
    const row = holding(member) ?? named(member);
    if (row) return row;
  }
  return undefined;
}

function findAnchor(scroller: HTMLElement): Anchor | null {
  const top = scroller.getBoundingClientRect().top;
  for (const row of rowsOf(scroller)) {
    const rect = boxOf(row);
    if (rect && rect.bottom > top) return { ...placeOf(row), offset: rect.top - top };
  }
  return null;
}

export function useScrollAnchor(
  scrollRef: RefObject<HTMLElement | null>,
  transcriptRef: RefObject<HTMLElement | null>,
  followingRef: RefObject<boolean>,
  active: boolean,
): void {
  useEffect(() => {
    const scroller = scrollRef.current;
    const transcript = transcriptRef.current;
    if (!scroller || !transcript || !active) return;
    let anchor: Anchor | null = null;
    const remember = () => {
      anchor = followingRef.current ? null : findAnchor(scroller);
    };
    const repoint = () => {
      if (!anchor) return;
      const row = standingFor(rowsOf(scroller), anchor);
      if (row) anchor = { ...placeOf(row), offset: anchor.offset };
    };
    const hold = () => {
      if (followingRef.current || !anchor) return;
      const row = standingFor(rowsOf(scroller), anchor);
      if (!row) {
        remember();
        return;
      }
      const box = boxOf(row);
      if (!box) return;
      const offset = box.top - scroller.getBoundingClientRect().top;
      const shift = anchorShift(anchor.offset, offset);
      if (shift !== 0) scroller.scrollTop += shift;
    };
    remember();
    scroller.addEventListener("scroll", remember, { passive: true });
    const observer = new ResizeObserver(hold);
    observer.observe(transcript);
    const rowChanges = new MutationObserver(repoint);
    rowChanges.observe(transcript, { childList: true });
    return () => {
      scroller.removeEventListener("scroll", remember);
      observer.disconnect();
      rowChanges.disconnect();
    };
  }, [scrollRef, transcriptRef, followingRef, active]);
}
