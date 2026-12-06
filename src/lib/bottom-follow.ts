import { useLayoutEffect, type RefObject } from "react";

export const BOTTOM_FOLLOW_THRESHOLD = 4;

export function shouldResumeBottomFollow({
  following,
  previousScrollTop,
  scrollTop,
  distanceFromBottom,
}: {
  following: boolean;
  previousScrollTop: number;
  scrollTop: number;
  distanceFromBottom: number;
}): boolean {
  return !following && scrollTop > previousScrollTop && distanceFromBottom < BOTTOM_FOLLOW_THRESHOLD;
}

export function useBottomFollowResize(
  transcriptRef: RefObject<HTMLElement | null>,
  onGrow: () => void,
  observeKey: string | null,
  viewportRef?: RefObject<HTMLElement | null>,
): void {
  useLayoutEffect(() => {
    const transcript = transcriptRef.current;
    if (!transcript || observeKey === null) return;

    const observer = new ResizeObserver(onGrow);
    observer.observe(transcript);
    const viewport = viewportRef?.current;
    if (viewport) observer.observe(viewport);
    return () => observer.disconnect();
  }, [onGrow, observeKey, transcriptRef, viewportRef]);
}
