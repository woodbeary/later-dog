import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DependencyList,
  type PointerEvent,
  type TouchEvent,
  type WheelEvent,
} from "react";
import { flushSync } from "react-dom";
import { BOTTOM_FOLLOW_THRESHOLD, shouldResumeBottomFollow, useBottomFollowResize } from "@/lib/bottom-follow";
import { useFocusMessage } from "@/lib/focus-message";
import {
  layoutTopOf,
  newestRowOf,
  nextFollowStep,
  passedSendTop,
  roomBelowSend,
  rowWithId,
  sendBringsToLatest,
  sendOutgrown,
  sendScrollTop,
  topInsetOf,
  type NewestRowSeen,
  type SendPlace,
} from "@/lib/follow-latest";
import {
  TRANSCRIPT_WINDOW_SIZE,
  countedBefore,
  filledWindow,
  focusWindowRange,
  followWindowStart,
  openingWindow,
  resolveTranscriptWindow,
  stagedStart,
  widenedWindow,
  windowEndAfter,
  windowStartBefore,
  type CountsInWindow,
} from "@/lib/transcript-window";
import { useStoreDispatch, useStoreSelector } from "@/state/store-selectors";
import { LANDING_CHECK_MS, landingReport, landingTrouble, sendLandingReport, ViewportTrace } from "@/lib/viewport-trace";

export function scrollBehavior(): ScrollBehavior {
  if (typeof document !== "undefined" && document.documentElement.dataset.reducedMotion === "true") return "auto";
  return globalThis.window?.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";
}

export function endKeyScrolls(event: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "defaultPrevented">, target: EventTarget | null, scroller: HTMLElement | null = null): boolean {
  if (event.key !== "End" || event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return false;
  if (target instanceof HTMLInputElement || target instanceof HTMLSelectElement) return false;
  if (target instanceof HTMLTextAreaElement) return target.value.length === 0 && Boolean(target.closest("[data-composer-surface]"));
  if (target instanceof HTMLElement && (target.isContentEditable || target.closest("button, a[href], [role=button], [role=menu], [role=listbox], [role=tree], [contenteditable]:not([contenteditable=false])"))) return false;
  const ownerDocument = scroller?.ownerDocument ?? globalThis.document;
  if (target === ownerDocument?.body || target === ownerDocument?.documentElement) return true;
  return Boolean(scroller && target instanceof Node && scroller.contains(target));
}

export const TYPING_PAUSE_MS = 300;

const LEAVE_BOTTOM_KEYS = new Set(["PageUp", "Home", "ArrowUp"]);

export const SEND_PLACE_TRIES = 3;

interface SendPin {
  id: string;
  sendId: string | null;
  held: boolean;
  top: number | null;
}

export function scrollKeyLeavesBottom(
  event: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey" | "defaultPrevented">,
  target: EventTarget | null,
  scroller: HTMLElement | null,
): boolean {
  if (!LEAVE_BOTTOM_KEYS.has(event.key) || event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return false;
  if (!scroller || scroller.scrollHeight <= scroller.clientHeight) return false;
  if (target === scroller.ownerDocument.body || target === scroller.ownerDocument.documentElement) return true;
  if (!(target instanceof Node) || !scroller.contains(target)) return false;
  const typing = target instanceof HTMLTextAreaElement || target instanceof HTMLInputElement || (target instanceof HTMLElement && target.isContentEditable);
  return !typing;
}

export function useTranscriptViewport<T extends { id: string; role?: string; sendId?: string }>({
  ownerId,
  threadId,
  messages,
  pinOn,
  transcriptShown = true,
  counts,
  unread,
}: {
  ownerId: string;
  threadId: string;
  messages: readonly T[];
  pinOn: DependencyList;
  transcriptShown?: boolean;
  counts?: CountsInWindow<T>;
  unread?: (message: T) => boolean;
}) {
  const dispatch = useStoreDispatch();
  const focusMessage = useStoreSelector((state) => (state.focusMessage?.threadId === threadId ? state.focusMessage : null));
  const olderPending = useStoreSelector((state) => Boolean(state.loadingOlder[threadId]));
  const scrollRef = useRef<HTMLDivElement>(null);
  const transcriptRef = useRef<HTMLDivElement>(null);
  const sendRoomRef = useRef<HTMLDivElement>(null);
  const sendPin = useRef<SendPin | null>(null);
  const sendRoomNow = useRef(0);
  const sendPlaceFrame = useRef<number | null>(null);
  const [sendHeld, setSendHeld] = useState(false);
  const [trace] = useState(() => new ViewportTrace());
  const landingTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [follow, setFollow] = useState(true);
  const followRef = useRef(true);
  const previousScrollTop = useRef(0);
  const touchY = useRef(0);

  const transcriptKey = `${ownerId}:${threadId}`;
  const tailStart = useMemo(() => windowStartBefore(messages, messages.length, TRANSCRIPT_WINDOW_SIZE, counts), [messages, counts]);
  const opening = useMemo(() => ({ ...openingWindow(transcriptKey, messages, counts, unread), ownerId }), [transcriptKey, messages, counts, unread, ownerId]);
  const [transcriptWindow, setTranscriptWindow] = useState(opening);
  const switched = transcriptWindow.key !== transcriptKey;
  const reopened = switched || (transcriptWindow.empty && messages.length > 0);
  const opensAtBottom = follow || transcriptWindow.ownerId !== ownerId;
  const reopening = opensAtBottom ? opening : filledWindow(opening, tailStart);
  const staged = reopened ? null : transcriptWindow.staged;
  const stagedAt = staged ? stagedStart(staged, messages) : -1;
  const stagingOver = staged !== null && (stagedAt <= tailStart || messages[0]?.id !== staged.oldestId);
  const nextStart = reopened
    ? reopening.start
    : !staged && follow && !sendHeld && transcriptWindow.end === null
      ? followWindowStart(messages, transcriptWindow.start, counts)
      : transcriptWindow.start;
  if (reopened) {
    setTranscriptWindow(reopening);
  } else if (stagingOver) {
    setTranscriptWindow(filledWindow(transcriptWindow, stagedAt < 0 ? tailStart : Math.min(stagedAt, tailStart)));
  } else if (!staged && nextStart !== transcriptWindow.start) {
    setTranscriptWindow({ ...transcriptWindow, start: nextStart, end: null });
  }
  const windowStart = staged && !stagingOver ? stagedAt : transcriptWindow.start;
  const lastKeyAt = useRef(Number.NEGATIVE_INFINITY);
  const latest = useRef({ messages, counts });
  latest.current = { messages, counts };
  const {
    visible: windowedMessages,
    hiddenCount: hiddenBeforeShown,
    laterCount,
    startIndex,
    endIndex,
  } = useMemo(
    () => resolveTranscriptWindow(messages, windowStart, TRANSCRIPT_WINDOW_SIZE, transcriptWindow.end, counts),
    [messages, windowStart, transcriptWindow.end, counts],
  );
  const filledStart = staged ? Math.min(startIndex, tailStart) : startIndex;
  const filledMessages = useMemo(
    () => (staged ? messages.slice(filledStart) : windowedMessages),
    [staged, windowedMessages, messages, filledStart],
  );
  const hiddenCount = useMemo(
    () => (filledStart === startIndex ? hiddenBeforeShown : countedBefore(messages, filledStart, counts)),
    [filledStart, startIndex, hiddenBeforeShown, messages, counts],
  );

  const setBottomFollow = useCallback((next: boolean) => {
    followRef.current = next;
    setFollow(next);
  }, []);
  const setSendRoom = (room: number) => {
    if (room === sendRoomNow.current) return;
    if (sendPin.current) trace.note("send.room", { room, was: sendRoomNow.current });
    sendRoomNow.current = room;
    const spacer = sendRoomRef.current;
    if (spacer) spacer.style.height = room > 0 ? `${room}px` : "";
  };
  const dropSendPin = (reason: string) => {
    if (sendPin.current) trace.note("send.drop", { reason });
    if (sendPlaceFrame.current !== null) cancelAnimationFrame(sendPlaceFrame.current);
    sendPlaceFrame.current = null;
    sendPin.current = null;
    setSendRoom(0);
    setSendHeld(false);
  };
  const releaseSend = (reason = "other") => {
    const pin = sendPin.current;
    if (!pin?.held) return;
    trace.note("send.release", { reason, scrollTop: scrollRef.current?.scrollTop ?? null });
    sendPin.current = { ...pin, held: false };
    setSendHeld(false);
  };
  const releaseSendRef = useRef(releaseSend);
  releaseSendRef.current = releaseSend;
  const sendPlaceOf = (el: HTMLElement, pin: SendPin): SendPlace | null => {
    const transcript = transcriptRef.current;
    if (!transcript) return null;
    const sent = pin.sendId ? latest.current.messages.findLast((message) => message.sendId === pin.sendId) : undefined;
    const row = rowWithId(transcript, sent?.id ?? pin.id);
    const rowTop = row ? layoutTopOf(row) : null;
    if (rowTop === null) return null;
    const scrollerTop = el.getBoundingClientRect().top;
    return {
      sentTop: rowTop - scrollerTop + el.scrollTop,
      contentBottom: transcript.getBoundingClientRect().bottom - scrollerTop + el.scrollTop,
      viewport: el.clientHeight,
      inset: topInsetOf(el),
    };
  };
  const keepSendRoom = (el: HTMLElement): SendPlace | null => {
    const pin = sendPin.current;
    if (!pin) return null;
    const place = sendPlaceOf(el, pin);
    if (!place) {
      dropSendPin("row-gone");
      return null;
    }
    const room = roomBelowSend(place);
    setSendRoom(room);
    if (room === 0 && !pin.held) sendPin.current = null;
    return place;
  };
  const placeSend = (tries: number) => {
    sendPlaceFrame.current = null;
    const el = scrollRef.current;
    const pin = sendPin.current;
    if (!el || !pin?.held) return;
    const place = sendPlaceOf(el, pin);
    if (!place) {
      if (tries < SEND_PLACE_TRIES) {
        trace.note("send.wait", { tries });
        sendPlaceFrame.current = requestAnimationFrame(() => placeSendRef.current(tries + 1));
        return;
      }
      dropSendPin("row-missing");
      void sendLandingReport(landingReport("row-missing", threadId, { tries, scrollTop: el.scrollTop, viewport: el.clientHeight }, trace.recent()));
      followBottomRef.current();
      return;
    }
    if (sendOutgrown(place)) {
      dropSendPin("outgrown");
      followBottomRef.current();
      return;
    }
    setSendRoom(roomBelowSend(place));
    const top = sendScrollTop(place);
    sendPin.current = { ...pin, top };
    const behavior = scrollBehavior();
    trace.note("send.place", { tries, sentTop: place.sentTop, contentBottom: place.contentBottom, viewport: place.viewport, inset: place.inset, room: sendRoomNow.current, top, scrollTop: el.scrollTop, smooth: behavior === "smooth" });
    if (behavior === "smooth" && top - el.scrollTop > 2 * el.clientHeight) el.scrollTop = top - el.clientHeight;
    el.scrollTo({ top, behavior });
    previousScrollTop.current = el.scrollTop;
    if (landingTimer.current) clearTimeout(landingTimer.current);
    landingTimer.current = setTimeout(() => checkLandingRef.current(), LANDING_CHECK_MS);
  };
  const checkLanding = () => {
    landingTimer.current = null;
    const el = scrollRef.current;
    const pin = sendPin.current;
    if (!el || !pin) return;
    const place = sendPlaceOf(el, pin);
    const expectedTop = place ? sendScrollTop(place) : null;
    const off = landingTrouble({ held: pin.held, scrollTop: el.scrollTop, expectedTop });
    trace.note("send.check", { held: pin.held, scrollTop: el.scrollTop, expectedTop, off });
    if (off === null) return;
    void sendLandingReport(landingReport("off-place", threadId, { off, scrollTop: el.scrollTop, expectedTop, room: sendRoomNow.current, viewport: el.clientHeight, inset: place?.inset ?? null, following: followRef.current }, trace.recent()));
  };
  const checkLandingRef = useRef(checkLanding);
  checkLandingRef.current = checkLanding;
  const placeSendRef = useRef(placeSend);
  placeSendRef.current = placeSend;
  const newestSeen = useRef<NewestRowSeen | null>(null);
  const followBottom = () => {
    const el = scrollRef.current;
    if (!el) return;
    const place = keepSendRoom(el);
    if (sendPin.current?.held) {
      if (place && followRef.current && sendOutgrown(place)) setBottomFollow(false);
      return;
    }
    if (!followRef.current) return;
    const step = nextFollowStep({
      key: transcriptKey,
      bottom: el.scrollHeight - el.clientHeight,
      scrollTop: el.scrollTop,
      inset: topInsetOf(el),
      row: newestRowOf(el, transcriptRef.current, latest.current.messages),
      seen: newestSeen.current,
    });
    newestSeen.current = step.seen;
    if (step.following) {
      el.scrollTo({ top: el.scrollHeight });
    } else {
      setBottomFollow(false);
      el.scrollTo({ top: step.top });
    }
    previousScrollTop.current = el.scrollTop;
  };
  const followBottomRef = useRef(followBottom);
  followBottomRef.current = followBottom;
  const followGrowth = useCallback(() => followBottomRef.current(), []);
  useBottomFollowResize(transcriptRef, followGrowth, transcriptShown ? transcriptKey : null, scrollRef);
  useLayoutEffect(() => () => {
    if (sendPlaceFrame.current !== null) cancelAnimationFrame(sendPlaceFrame.current);
    sendPlaceFrame.current = null;
    if (landingTimer.current) clearTimeout(landingTimer.current);
    landingTimer.current = null;
    sendPin.current = null;
    sendRoomNow.current = 0;
    if (sendRoomRef.current) sendRoomRef.current.style.height = "";
    setSendHeld(false);
  }, [transcriptKey]);

  useEffect(() => setBottomFollow(true), [ownerId, setBottomFollow]);

  const appliedFocus = useRef<number | null>(null);
  useEffect(() => {
    const focus = focusMessage;
    if (!focus || focus.consumed || appliedFocus.current === focus.nonce) return;
    const targetIndex = messages.findIndex((message) => message.id === focus.messageId);
    if (targetIndex < 0) return;
    appliedFocus.current = focus.nonce;
    const range = focusWindowRange(messages.length, targetIndex);
    releaseSendRef.current("focus");
    setBottomFollow(false);
    setTranscriptWindow({ key: transcriptKey, start: range.start, end: range.end, staged: null, empty: false, ownerId });
  }, [threadId, messages, setBottomFollow, focusMessage, transcriptKey, ownerId]);
  useFocusMessage(threadId, messages.length > 0);

  useEffect(() => {
    followBottomRef.current();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- pinOn is the caller's dependency list
  }, [ownerId, messages.length, ...pinOn]);

  const newestId = messages.at(-1)?.id ?? null;
  const newestSendId = messages.at(-1)?.sendId ?? null;
  const newestShown = useRef(newestId);
  useLayoutEffect(() => {
    const previous = newestShown.current;
    newestShown.current = newestId;
    if (newestId === null || !sendBringsToLatest(previous, newestId)) return;
    setBottomFollow(true);
    setTranscriptWindow((current) =>
      current.key === transcriptKey && current.end === null
        ? current
        : { key: transcriptKey, start: tailStart, end: null, staged: null, empty: false, ownerId },
    );
    if (sendPlaceFrame.current !== null) cancelAnimationFrame(sendPlaceFrame.current);
    trace.start();
    trace.note("send.start", { scrollTop: scrollRef.current?.scrollTop ?? null, scrollHeight: scrollRef.current?.scrollHeight ?? null, viewport: scrollRef.current?.clientHeight ?? null, following: followRef.current });
    sendPin.current = { id: newestId, sendId: newestSendId, held: true, top: null };
    setSendHeld(true);
    placeSendRef.current(0);
  }, [newestId, newestSendId, setBottomFollow, transcriptKey, tailStart, ownerId]);

  const preExpandHeight = useRef<{ key: string; height: number } | null>(null);
  const holdRowForPrepend = () => {
    preExpandHeight.current = scrollRef.current ? { key: transcriptKey, height: scrollRef.current.scrollHeight } : null;
    releaseSend("earlier");
    setBottomFollow(false);
  };
  const oldestId = messages[0]?.id;
  const stagedFirstId = transcriptWindow.staged?.firstId;
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const captured = preExpandHeight.current;
    if (!captured || !el) return;
    preExpandHeight.current = null;
    if (captured.key !== transcriptKey) return;
    el.scrollTop += el.scrollHeight - captured.height;
    previousScrollTop.current = el.scrollTop;
  }, [transcriptWindow.start, stagedFirstId, oldestId, transcriptKey]);

  const waitingToFill = staged !== null && !stagingOver;
  useEffect(() => {
    if (!waitingToFill) return;
    let frame = 0;
    const widen = () => {
      if (performance.now() - lastKeyAt.current < TYPING_PAUSE_MS) {
        frame = requestAnimationFrame(widen);
        return;
      }
      const held = !followRef.current && scrollRef.current ? { key: transcriptKey, height: scrollRef.current.scrollHeight } : null;
      if (held) preExpandHeight.current = held;
      flushSync(() => {
        setTranscriptWindow((current) => (current.key === transcriptKey ? widenedWindow(current, latest.current.messages, latest.current.counts) : current));
      });
      if (preExpandHeight.current === held) preExpandHeight.current = null;
    };
    frame = requestAnimationFrame(widen);
    return () => cancelAnimationFrame(frame);
  }, [waitingToFill, transcriptKey, stagedFirstId]);

  const showEarlier = () => {
    holdRowForPrepend();
    const start = windowStartBefore(messages, filledStart, TRANSCRIPT_WINDOW_SIZE, counts);
    setTranscriptWindow((w) => filledWindow(w, start));
  };
  const showLater = () => {
    releaseSend("later");
    setBottomFollow(false);
    const nextEnd = windowEndAfter(messages, endIndex, TRANSCRIPT_WINDOW_SIZE, counts);
    setTranscriptWindow((w) => ({ ...w, end: nextEnd >= messages.length ? null : nextEnd }));
  };
  const loadOlder = () => {
    holdRowForPrepend();
    dispatch({ type: "loadOlderMessages", threadId });
  };

  const jumpRef = useRef<() => void>(() => {});
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      lastKeyAt.current = performance.now();
      if (scrollKeyLeavesBottom(e, e.target, scrollRef.current)) {
        releaseSendRef.current("key");
        setBottomFollow(false);
      }
      if (endKeyScrolls(e, e.target, scrollRef.current) && !document.querySelector('[role="dialog"][aria-modal="true"]')) {
        e.preventDefault();
        jumpRef.current();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [setBottomFollow]);

  const atEnd = () => {
    const el = scrollRef.current;
    return !el || el.scrollHeight - el.scrollTop - el.clientHeight < BOTTOM_FOLLOW_THRESHOLD;
  };
  const jumpToLatest = () => {
    releaseSend("jump");
    setBottomFollow(true);
    setTranscriptWindow({ key: transcriptKey, start: tailStart, end: null, staged: null, empty: false, ownerId });
    requestAnimationFrame(() => {
      scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: scrollBehavior() });
    });
  };
  jumpRef.current = jumpToLatest;
  const scrollToUnread = () => {
    const divider = scrollRef.current?.querySelector<HTMLElement>("[data-unread-divider]");
    if (!divider) return;
    setBottomFollow(false);
    divider.scrollIntoView({ block: "start", behavior: scrollBehavior() });
  };

  const scrollHandlers = {
    onPointerDown: (e: PointerEvent<HTMLDivElement>) => {
      const el = scrollRef.current;
      if (el && e.target === el && e.nativeEvent.offsetX >= el.clientWidth) {
        releaseSend("scrollbar");
        setBottomFollow(false);
      }
    },
    onWheel: (e: WheelEvent<HTMLDivElement>) => {
      if (e.deltaY < 0) {
        releaseSend("wheel");
        setBottomFollow(false);
      } else if (atEnd()) setBottomFollow(true);
    },
    onTouchStart: (e: TouchEvent<HTMLDivElement>) => {
      touchY.current = e.touches[0]?.clientY ?? 0;
    },
    onTouchMove: (e: TouchEvent<HTMLDivElement>) => {
      const y = e.touches[0]?.clientY ?? 0;
      if (y > touchY.current + 4) {
        releaseSend("touch");
        setBottomFollow(false);
      } else if (atEnd()) setBottomFollow(true);
    },
    onScroll: () => {
      const el = scrollRef.current;
      if (!el) return;
      const scrollTop = el.scrollTop;
      const pin = sendPin.current;
      if (pin?.held && Math.abs(scrollTop - previousScrollTop.current) > 1) trace.note("send.scroll", { scrollTop, from: previousScrollTop.current });
      if (pin?.held && scrollTop > previousScrollTop.current && passedSendTop(scrollTop, pin.top)) releaseSend("scrolled-past");
      const resume = shouldResumeBottomFollow({
        following: followRef.current,
        previousScrollTop: previousScrollTop.current,
        scrollTop,
        distanceFromBottom: el.scrollHeight - scrollTop - el.clientHeight,
      });
      previousScrollTop.current = scrollTop;
      if (resume) setBottomFollow(true);
    },
  };

  return {
    scrollRef,
    transcriptRef,
    sendRoomRef,
    transcriptKey,
    following: follow,
    followingRef: followRef,
    windowedMessages,
    filledMessages,
    hiddenCount,
    laterCount,
    olderPending,
    showEarlier,
    showLater,
    loadOlder,
    jumpToLatest,
    scrollToUnread,
    scrollHandlers,
  };
}
