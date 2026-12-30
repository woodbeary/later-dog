import type { DependencyList } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const react = vi.hoisted(() => {
  type Committed = { deps?: DependencyList; cleanup?: void | (() => void) };
  type Pending = { slot: number; layout: boolean; deps?: DependencyList; run: () => void | (() => void) };
  const runtime = { slots: [] as unknown[], cursor: 0, dirty: false, pending: [] as Pending[], commitNow: () => {} };
  const same = (a?: DependencyList, b?: DependencyList) =>
    Boolean(a && b && a.length === b.length && a.every((value, index) => Object.is(value, b[index])));
  const effect = (layout: boolean) => (run: () => void | (() => void), deps?: DependencyList) => {
    const slot = runtime.cursor++;
    if (same((runtime.slots[slot] as Committed | undefined)?.deps, deps)) return;
    runtime.pending.push({ slot, layout, deps, run });
  };
  const memo = <T,>(factory: () => T, deps: DependencyList): T => {
    const slot = runtime.cursor++;
    const held = runtime.slots[slot] as { value: T; deps: DependencyList } | undefined;
    if (held && same(held.deps, deps)) return held.value;
    const value = factory();
    runtime.slots[slot] = { value, deps };
    return value;
  };
  const hooks = {
    useState<T>(initial: T | (() => T)) {
      const slot = runtime.cursor++;
      if (!runtime.slots[slot]) {
        const cell = {
          value: typeof initial === "function" ? (initial as () => T)() : initial,
          set: (next: T | ((current: T) => T)) => {
            const value = typeof next === "function" ? (next as (current: T) => T)(cell.value) : next;
            if (Object.is(value, cell.value)) return;
            cell.value = value;
            runtime.dirty = true;
          },
        };
        runtime.slots[slot] = cell;
      }
      const cell = runtime.slots[slot] as { value: T; set: (next: T | ((current: T) => T)) => void };
      return [cell.value, cell.set] as const;
    },
    useRef<T>(initial: T) {
      const slot = runtime.cursor++;
      return (runtime.slots[slot] ??= { current: initial }) as { current: T };
    },
    useMemo: memo,
    useCallback: <T,>(callback: T, deps: DependencyList) => memo(() => callback, deps),
    useEffect: effect(false),
    useLayoutEffect: effect(true),
  };
  function render(draw: () => void, commit: () => void) {
    for (let pass = 0; pass < 20; pass++) {
      runtime.cursor = 0;
      runtime.dirty = false;
      runtime.pending = [];
      draw();
      if (runtime.dirty) continue;
      commit();
      const pending = [...runtime.pending.filter((e) => e.layout), ...runtime.pending.filter((e) => !e.layout)];
      for (const { slot, deps, run } of pending) {
        (runtime.slots[slot] as Committed | undefined)?.cleanup?.();
        runtime.slots[slot] = { deps, cleanup: run() };
      }
      if (!runtime.dirty) return;
    }
    throw new Error("render did not settle");
  }
  return { runtime, hooks, render };
});
vi.mock("react", async (original) => ({ ...await original<typeof import("react")>(), ...react.hooks }));
vi.mock("react-dom", () => ({
  flushSync: (update: () => void) => {
    update();
    react.runtime.commitNow();
  },
}));

const store = vi.hoisted(() => ({
  state: {
    focusMessage: null as null | { threadId: string; messageId: string; nonce: number; consumed: boolean },
    loadingOlder: {} as Record<string, true>,
  },
  dispatch: (() => {}) as (action: unknown) => void,
}));
vi.mock("@/state/store-selectors", async (original) => ({ ...await original<typeof import("@/state/store-selectors")>(), ...await (await import("@/testing/store-selectors")).selectorsOverMockedStore() }));
vi.mock("@/state/store", () => ({ useStore: () => store }));
vi.mock("@/lib/focus-message", () => ({ useFocusMessage: () => {} }));

import { FAR_FROM_LATEST_PX } from "@/lib/follow-latest";
import { useTranscriptViewport } from "./use-transcript-viewport";

type Row = { id: string; role?: "user" | "bot"; sendId?: string };
const rows = (count: number, from = 0): Row[] => Array.from({ length: count }, (_, index) => ({ id: `m${from + index}` }));

const ROW = 50;
const page = {
  body: { name: "body" },
  documentElement: { name: "html" },
  defaultView: { getComputedStyle: (element: { inset?: number; pad?: number }) => ({ scrollPaddingTop: `${element.inset ?? 0}px`, paddingBottom: `${element.pad ?? 0}px` }) },
};
class Scroller {
  ownerDocument = page;
  inside = new Set<unknown>();
  contains(node: unknown) {
    return node === this || this.inside.has(node);
  }
  rows = 0;
  ids: string[] = [];
  tall = new Map<string, number>();
  inset = 0;
  extra = 0;
  scrollTop = 0;
  clientHeight = 400;
  clientWidth = 400;
  calls: ScrollToOptions[] = [];
  get contentHeight(): number {
    return this.rows * ROW + this.extra + this.transcript.pad + [...this.tall].reduce((sum, [id, height]) => sum + (this.ids.includes(id) ? height - ROW : 0), 0);
  }
  get scrollHeight() {
    return this.contentHeight;
  }
  getBoundingClientRect() {
    return { top: 0 } as DOMRect;
  }
  topOf(id: string) {
    let top = 0;
    for (const shown of this.ids) {
      if (shown === id) return top;
      top += this.tall.get(shown) ?? ROW;
    }
    return top;
  }
  transcript = {
    ownerDocument: page,
    pad: 0,
    getBoundingClientRect: () => ({ bottom: this.contentHeight - this.scrollTop }) as DOMRect,
    querySelectorAll: () =>
      this.ids.map((id) => ({
        dataset: { mid: id },
        children: [{ getBoundingClientRect: () => ({ top: this.topOf(id) - this.scrollTop, height: this.tall.get(id) ?? ROW }) }],
      })),
  };
  get bottom() {
    return Math.max(0, this.scrollHeight - this.clientHeight);
  }
  scrollTo(options: ScrollToOptions) {
    this.calls.push(options);
    this.scrollTop = Math.max(0, Math.min(options.top ?? this.scrollTop, this.bottom));
  }
}

type Props = Parameters<typeof useTranscriptViewport<Row>>[0];
let scroller: Scroller;
let frames: FrameRequestCallback[];
let keyListeners: Set<(event: Partial<KeyboardEvent>) => void>;
let observers: number;
let growth: (() => void)[];
let dispatched: unknown[];

function mount(initial: Partial<Props> = {}, { opening = false }: { opening?: boolean } = {}) {
  let props: Props = { ownerId: "bot", threadId: "thread", messages: rows(10), pinOn: [false], ...initial };
  let result!: ReturnType<typeof useTranscriptViewport<Row>>;
  const draw = () => {
    result = useTranscriptViewport(props);
  };
  const commit = () => {
    result.scrollRef.current = scroller as unknown as HTMLDivElement;
    result.transcriptRef.current = scroller.transcript as unknown as HTMLDivElement;
    scroller.rows = result.windowedMessages.length;
    scroller.ids = result.windowedMessages.map((row) => row.id);
    scroller.scrollTop = Math.min(scroller.scrollTop, scroller.bottom);
  };
  const flushFrames = () => {
    const queued = frames;
    frames = [];
    for (const frame of queued) frame(0);
  };
  const settle = () => {
    for (let round = 0; round < 20 && frames.length > 0; round++) {
      flushFrames();
      react.render(draw, commit);
    }
  };
  let holdOpening = opening;
  react.runtime.commitNow = () => react.render(draw, commit);
  react.render(draw, commit);
  if (!holdOpening) settle();
  return {
    get current() {
      return result;
    },
    rerender(next: Partial<Props>) {
      props = { ...props, ...next };
      react.render(draw, commit);
      if (!holdOpening) settle();
    },
    act(handler: () => void) {
      handler();
      react.render(draw, commit);
      if (!holdOpening) settle();
    },
    frame(beforeNextDraw: () => void = () => {}) {
      flushFrames();
      beforeNextDraw();
      react.render(draw, commit);
    },
    settle() {
      holdOpening = false;
      settle();
    },
  };
}

beforeEach(() => {
  react.runtime.slots = [];
  scroller = new Scroller();
  frames = [];
  keyListeners = new Set();
  observers = 0;
  growth = [];
  dispatched = [];
  store.state.focusMessage = null;
  store.state.loadingOlder = {};
  store.dispatch = (action) => dispatched.push(action);
  vi.stubGlobal("window", {
    addEventListener: (_: string, listener: (event: Partial<KeyboardEvent>) => void) => keyListeners.add(listener),
    removeEventListener: (_: string, listener: (event: Partial<KeyboardEvent>) => void) => keyListeners.delete(listener),
  });
  const asked = new Map<number, FrameRequestCallback>();
  vi.stubGlobal("requestAnimationFrame", (frame: FrameRequestCallback) => {
    asked.set(asked.size + 1, frame);
    frames.push(frame);
    return asked.size;
  });
  vi.stubGlobal("cancelAnimationFrame", (handle: number) => {
    frames = frames.filter((frame) => frame !== asked.get(handle));
  });
  vi.stubGlobal("ResizeObserver", class {
    constructor(onGrow: () => void) {
      observers++;
      growth.push(onGrow);
    }
    observe() {}
    disconnect() {}
  });
  vi.stubGlobal("HTMLTextAreaElement", class {});
  vi.stubGlobal("HTMLInputElement", class {});
  vi.stubGlobal("HTMLElement", class { closest() { return null; } });
  vi.stubGlobal("Node", class {});
  return () => vi.unstubAllGlobals();
});

const press = (key: string, target: unknown = page.body, extra: Partial<KeyboardEvent> = {}) => {
  for (const listener of keyListeners) listener({ key, target, ...extra } as unknown as KeyboardEvent);
};

describe("transcript viewport", () => {
  it("opens a long chat on its newest rows, then fills the rest a frame at a time while staying at the bottom", () => {
    const view = mount({ messages: rows(300) }, { opening: true });
    expect(view.current.windowedMessages).toHaveLength(30);
    expect(view.current.windowedMessages.at(-1)?.id).toBe("m299");
    expect(scroller.scrollTop).toBe(scroller.bottom);

    const shown = [30];
    for (let step = 0; step < 6 && shown.at(-1)! < 120; step++) {
      view.frame();
      shown.push(view.current.windowedMessages.length);
    }
    expect(shown).toEqual([30, 60, 90, 120]);
    expect(view.current.windowedMessages[0]?.id).toBe("m180");
    expect(view.current.following).toBe(true);
    view.frame();
    expect(view.current.windowedMessages).toHaveLength(120);
  });

  it("names the rows of the filled window from the first frame, so what is counted against them never changes during the fill", () => {
    const view = mount({ messages: rows(300) }, { opening: true });
    const filled = () => view.current.filledMessages.map((row) => row.id);
    const whole = rows(120, 180).map((row) => row.id);
    expect(view.current.windowedMessages).toHaveLength(30);
    expect(filled()).toEqual(whole);
    view.frame();
    expect(view.current.windowedMessages).toHaveLength(60);
    expect(filled()).toEqual(whole);
    view.settle();
    expect(view.current.filledMessages).toBe(view.current.windowedMessages);
    expect(filled()).toEqual(whole);
  });

  it("counts the rows above the filled window at every step, so the offer of earlier rows never appears and then goes or changes its number", () => {
    const hiddenAtEachStep = (count: number) => {
      react.runtime.slots = [];
      const view = mount({ messages: rows(count) }, { opening: true });
      const shown = [view.current.windowedMessages.length];
      const hidden = [view.current.hiddenCount];
      for (let step = 0; step < 6 && shown.at(-1)! < Math.min(count, 120); step++) {
        view.frame();
        shown.push(view.current.windowedMessages.length);
        hidden.push(view.current.hiddenCount);
      }
      return { shown, hidden };
    };
    expect(hiddenAtEachStep(100)).toEqual({ shown: [30, 60, 90, 100], hidden: [0, 0, 0, 0] });
    expect(hiddenAtEachStep(300)).toEqual({ shown: [30, 60, 90, 120], hidden: [180, 180, 180, 180] });

    react.runtime.slots = [];
    const everyOther = (row: Row) => Number(row.id.slice(1)) % 2 === 0;
    const counted = mount({ messages: rows(300), counts: everyOther }, { opening: true });
    const settledAt = counted.current.hiddenCount;
    expect(counted.current.filledMessages.length).toBeGreaterThan(counted.current.windowedMessages.length);
    counted.settle();
    expect(counted.current.filledMessages).toBe(counted.current.windowedMessages);
    expect(counted.current.hiddenCount).toBe(settledAt);
    expect(settledAt).toBe(30);
  });

  it("keeps the reader's row where it is when they scroll up before the rest has filled in", () => {
    const view = mount({ messages: rows(300) }, { opening: true });
    view.act(() => view.current.scrollHandlers.onWheel({ deltaY: -40 } as never));
    scroller.scrollTop = 600;
    view.frame();
    expect(view.current.windowedMessages).toHaveLength(60);
    expect(scroller.scrollTop).toBe(600 + 30 * ROW);
    view.settle();
    expect(view.current.windowedMessages).toHaveLength(120);
    expect(scroller.scrollTop).toBe(600 + 90 * ROW);
    expect(view.current.following).toBe(false);
  });

  it("fills in within the frame that asks, so a reply growing underneath cannot hold it back or move a reader who scrolled up", () => {
    const view = mount({ messages: rows(300) }, { opening: true });
    view.act(() => view.current.scrollHandlers.onWheel({ deltaY: -40 } as never));
    scroller.scrollTop = 600;
    const shown: number[] = [];
    for (let step = 1; step <= 3; step++) {
      view.frame(() => {
        shown.push(view.current.windowedMessages.length);
        scroller.extra += 200;
      });
      expect(scroller.scrollTop).toBe(600 + step * 30 * ROW);
    }
    expect(shown).toEqual([60, 90, 120]);
    scroller.extra += 200;
    view.rerender({ pinOn: [true] });
    view.settle();
    expect(scroller.scrollTop).toBe(600 + 90 * ROW);
    expect(view.current.following).toBe(false);
  });

  it("finishes the fill before showing earlier rows, and keeps the reader's row", () => {
    const view = mount({ messages: rows(400) }, { opening: true });
    view.frame();
    expect(view.current.windowedMessages).toHaveLength(60);
    scroller.scrollTop = 200;
    view.act(() => view.current.showEarlier());
    expect(view.current.windowedMessages).toHaveLength(240);
    expect(view.current.windowedMessages[0]?.id).toBe("m160");
    expect(view.current.filledMessages).toBe(view.current.windowedMessages);
    expect(scroller.scrollTop).toBe(200 + 180 * ROW);
    expect(frames).toHaveLength(0);
    scroller.extra += 300;
    view.rerender({ pinOn: [true] });
    view.settle();
    expect(view.current.windowedMessages).toHaveLength(240);
    expect(scroller.scrollTop).toBe(200 + 180 * ROW);
  });

  it("shows the same rows and then the whole tail when an older page lands during the fill", () => {
    const view = mount({ messages: rows(150, 200) }, { opening: true });
    expect(view.current.windowedMessages.map((row) => row.id)).toEqual(rows(30, 320).map((row) => row.id));
    view.rerender({ messages: rows(350) });
    expect(view.current.windowedMessages).toHaveLength(120);
    expect(view.current.windowedMessages[0]?.id).toBe("m230");
    expect(view.current.windowedMessages.at(-1)?.id).toBe("m349");
    expect(view.current.hiddenCount).toBe(230);
    expect(frames).toHaveLength(0);
    expect(scroller.scrollTop).toBe(scroller.bottom);
  });

  it("never shows more than a window when a burst of new rows lands during the fill", () => {
    const view = mount({ messages: rows(300) }, { opening: true });
    view.frame();
    expect(view.current.windowedMessages).toHaveLength(60);
    view.rerender({ messages: rows(500) });
    expect(view.current.windowedMessages).toHaveLength(120);
    expect(view.current.windowedMessages.at(-1)?.id).toBe("m499");
    expect(frames).toHaveLength(0);
    expect(scroller.scrollTop).toBe(scroller.bottom);
  });

  it("keeps a reader who scrolled up on their rows when a burst of new rows ends the fill", () => {
    const view = mount({ messages: rows(300) }, { opening: true });
    view.act(() => view.current.scrollHandlers.onWheel({ deltaY: -40 } as never));
    scroller.scrollTop = 300;
    view.rerender({ messages: rows(500) });
    expect(view.current.windowedMessages[0]?.id).toBe("m270");
    expect(view.current.windowedMessages).toHaveLength(230);
    expect(scroller.scrollTop).toBe(300);
    expect(frames).toHaveLength(0);
  });

  it("falls back to the tail when the row the fill was counting from is gone", () => {
    const view = mount({ messages: rows(300) }, { opening: true });
    view.rerender({ messages: rows(200) });
    expect(view.current.windowedMessages).toHaveLength(120);
    expect(view.current.windowedMessages[0]?.id).toBe("m80");
    expect(frames).toHaveLength(0);
  });

  it("jumps to the latest rows during the fill and shows the whole window at once", () => {
    const view = mount({ messages: rows(300) }, { opening: true });
    view.act(() => view.current.jumpToLatest());
    expect(view.current.windowedMessages).toHaveLength(120);
    expect(view.current.windowedMessages[0]?.id).toBe("m180");
    expect(view.current.following).toBe(true);
    view.settle();
    expect(view.current.windowedMessages).toHaveLength(120);
    expect(scroller.calls.at(-1)).toEqual({ top: 120 * ROW, behavior: "smooth" });
  });

  it("opens around a search result that arrives during the fill and stops filling", () => {
    const view = mount({ messages: rows(300) }, { opening: true });
    expect(view.current.windowedMessages).toHaveLength(30);
    store.state.focusMessage = { threadId: "thread", messageId: "m10", nonce: 7, consumed: false };
    view.rerender({});
    expect(view.current.windowedMessages.map((row) => row.id)).toContain("m10");
    expect(view.current.windowedMessages).toHaveLength(120);
    expect(view.current.laterCount).toBe(180);
    expect(view.current.following).toBe(false);
    view.settle();
    expect(view.current.windowedMessages[0]?.id).toBe("m0");
    expect(view.current.windowedMessages).toHaveLength(120);
  });

  it("opens another thread of the same dog on its whole window when the reader had scrolled up", () => {
    const view = mount({ messages: rows(300) });
    view.act(() => view.current.scrollHandlers.onWheel({ deltaY: -40 } as never));
    expect(view.current.following).toBe(false);
    view.rerender({ threadId: "side", messages: rows(300, 1_000) });
    expect(view.current.windowedMessages).toHaveLength(120);
    expect(view.current.windowedMessages[0]?.id).toBe("m1180");
    expect(view.current.filledMessages).toBe(view.current.windowedMessages);
    expect(frames).toHaveLength(0);
  });

  it("opens on the whole window at once when the first unread row is older than the newest rows", () => {
    const unreadFrom = (first: number) => (row: Row) => Number(row.id.slice(1)) >= first;
    const many = mount({ messages: rows(300), unread: unreadFrom(250) }, { opening: true });
    expect(many.current.windowedMessages).toHaveLength(120);
    expect(many.current.windowedMessages[0]?.id).toBe("m180");
    expect(frames).toHaveLength(0);
    expect(scroller.scrollTop).toBe(scroller.bottom);

    react.runtime.slots = [];
    const few = mount({ messages: rows(300), unread: unreadFrom(290) }, { opening: true });
    expect(few.current.windowedMessages).toHaveLength(30);
    few.settle();
    expect(few.current.windowedMessages).toHaveLength(120);
  });

  it("waits for a pause in typing before filling in the rest", () => {
    let clock = 1_000;
    vi.stubGlobal("performance", { now: () => clock });
    const view = mount({ messages: rows(300) }, { opening: true });
    press("a", {});
    view.frame();
    clock += 200;
    view.frame();
    expect(view.current.windowedMessages).toHaveLength(30);
    clock += 150;
    view.frame();
    expect(view.current.windowedMessages).toHaveLength(60);
    view.settle();
    expect(view.current.windowedMessages).toHaveLength(120);
  });

  it("starts again on a short tail when another chat opens, and when a chat's messages arrive after it opened", () => {
    const view = mount({ messages: rows(300) });
    expect(view.current.windowedMessages).toHaveLength(120);
    view.rerender({ ownerId: "other", threadId: "other-thread", messages: [] });
    expect(view.current.windowedMessages).toHaveLength(0);
    view.settle();

    const late = mount({ ownerId: "late", threadId: "late-thread", messages: [] }, { opening: true });
    late.rerender({ messages: rows(200) });
    expect(late.current.windowedMessages).toHaveLength(30);
    late.settle();
    expect(late.current.windowedMessages).toHaveLength(120);
  });

  it("follows new rows to the bottom until the reader scrolls up", () => {
    const view = mount({ messages: rows(10) });
    expect(view.current.following).toBe(true);
    expect(scroller.scrollTop).toBe(scroller.bottom);

    view.rerender({ messages: rows(11) });
    expect(scroller.scrollTop).toBe(11 * ROW - 400);

    scroller.extra = 80;
    view.rerender({ pinOn: [true] });
    expect(scroller.scrollTop).toBe(11 * ROW + 80 - 400);

    view.act(() => view.current.scrollHandlers.onWheel({ deltaY: -40 } as never));
    expect(view.current.following).toBe(false);
    const reading = scroller.scrollTop;
    view.rerender({ messages: rows(12) });
    expect(scroller.scrollTop).toBe(reading);
  });

  it("keeps the reader's position when End belongs to another control, and still jumps from the page", () => {
    vi.stubGlobal("HTMLSelectElement", class {});
    vi.stubGlobal("document", { ...page, documentElement: { ...page.documentElement, dataset: {} }, querySelector: () => null });
    const view = mount({ messages: rows(300) });
    view.act(() => view.current.showEarlier());
    view.act(() => view.current.scrollHandlers.onWheel({ deltaY: -40 } as never));
    scroller.scrollTop = 200;
    const position = scroller.scrollTop;
    const shown = view.current.windowedMessages.map(row => row.id);
    const calls = scroller.calls.length;
    const preventDefault = vi.fn();
    view.act(() => press("End", new HTMLElement(), { preventDefault }));
    expect(view.current.following).toBe(false);
    expect(scroller.scrollTop).toBe(position);
    expect(scroller.calls).toHaveLength(calls);
    expect(view.current.windowedMessages.map(row => row.id)).toEqual(shown);
    expect(preventDefault).not.toHaveBeenCalled();
    view.act(() => press("End", page.body, { preventDefault }));
    expect(view.current.following).toBe(true);
    expect(scroller.scrollTop).toBe(scroller.bottom);
    expect(preventDefault).toHaveBeenCalledOnce();
  });

  it("treats scrollbar grabs, scroll keys and a dragging finger as leaving the bottom", () => {
    const view = mount({ messages: rows(30) });
    view.act(() =>
      view.current.scrollHandlers.onPointerDown({ target: scroller, nativeEvent: { offsetX: 404 } } as never),
    );
    expect(view.current.following).toBe(false);

    view.act(() => {
      scroller.scrollTop = 200;
      view.current.scrollHandlers.onScroll();
    });
    expect(view.current.following).toBe(false);
    view.act(() => {
      scroller.scrollTop = scroller.bottom;
      view.current.scrollHandlers.onScroll();
    });
    expect(view.current.following).toBe(true);

    view.act(() => press("ArrowUp", new HTMLTextAreaElement()));
    expect(view.current.following).toBe(true);
    view.act(() => press("PageUp"));
    expect(view.current.following).toBe(false);

    view.act(() => view.current.scrollHandlers.onWheel({ deltaY: 30 } as never));
    expect(view.current.following).toBe(true);
    view.act(() => view.current.scrollHandlers.onTouchStart({ touches: [{ clientY: 100 }] } as never));
    view.act(() => view.current.scrollHandlers.onTouchMove({ touches: [{ clientY: 110 }] } as never));
    expect(view.current.following).toBe(false);
  });

  it("mounts only the last window of a long thread and re-tails it when another thread opens", () => {
    const view = mount({ messages: rows(300) });
    expect(view.current.windowedMessages).toHaveLength(120);
    expect(view.current.hiddenCount).toBe(180);

    view.act(() => view.current.showEarlier());
    expect(view.current.hiddenCount).toBe(60);

    view.rerender({ threadId: "other", messages: [{ id: "ask", role: "user" }, ...rows(299, 1_001)] });
    expect(view.current.transcriptKey).toBe("bot:other");
    expect(view.current.hiddenCount).toBe(180);
    expect(view.current.windowedMessages[0]?.id).toBe("m1180");
  });

  it("keeps the window bounded while the reader follows new rows", () => {
    const view = mount({ messages: rows(300) });
    for (let total = 301; total <= 900; total++) {
      view.rerender({ messages: rows(total) });
      expect(view.current.windowedMessages.length).toBeLessThanOrEqual(120);
      expect(scroller.scrollTop).toBe(scroller.bottom);
    }
    expect(view.current.windowedMessages[0]?.id).toBe("m780");
    expect(view.current.windowedMessages.at(-1)?.id).toBe("m899");
    expect(view.current.hiddenCount).toBe(780);
  });

  it("keeps the person's newest message mounted while a long turn follows it", () => {
    let thread: Row[] = [...rows(30), { id: "ask", role: "user" }];
    const view = mount({ messages: thread });
    for (let step = 0; step < 150; step++) {
      thread = [...thread, { id: `step${step}`, role: "bot" }];
      view.rerender({ messages: thread });
      expect(view.current.windowedMessages.map((row) => row.id)).toContain("ask");
      expect(scroller.scrollTop).toBe(scroller.bottom);
    }
    expect(view.current.windowedMessages[0]?.id).toBe("ask");
    expect(view.current.windowedMessages).toHaveLength(151);

    view.rerender({ messages: [...thread, { id: "ask2", role: "user" }] });
    expect(view.current.windowedMessages).toHaveLength(120);
    expect(view.current.windowedMessages.at(-1)?.id).toBe("ask2");
  });

  it("keeps the person's newest message mounted when many steps arrive at once", () => {
    const asked: Row[] = [...rows(30), { id: "ask", role: "user" }];
    const view = mount({ messages: asked });
    view.rerender({ messages: [...asked, ...rows(150, 100)] });
    expect(view.current.windowedMessages[0]?.id).toBe("ask");
    expect(scroller.scrollTop).toBe(scroller.bottom);
  });

  it("keeps the window to two windows while one long stretch follows a single message", () => {
    let thread: Row[] = [{ id: "ask", role: "user" }];
    const view = mount({ messages: thread });
    for (let step = 0; step < 600; step++) {
      thread = [...thread, { id: `step${step}`, role: "bot" }];
      view.rerender({ messages: thread });
      expect(view.current.windowedMessages.length).toBeLessThanOrEqual(2 * 120);
      expect(view.current.following).toBe(true);
      expect(scroller.scrollTop).toBe(scroller.bottom);
      if (thread.length <= 2 * 120) expect(view.current.windowedMessages[0]?.id).toBe("ask");
    }
    expect(view.current.windowedMessages).toHaveLength(120);
    expect(view.current.windowedMessages.at(-1)?.id).toBe("step599");
  });

  it("does not hold for a message that is already above the window", () => {
    let thread: Row[] = [...rows(30), { id: "ask", role: "user" }, ...rows(200, 1_000)];
    const view = mount({ messages: thread });
    expect(view.current.hiddenCount).toBe(111);
    for (let step = 0; step < 300; step++) {
      thread = [...thread, { id: `step${step}`, role: "bot" }];
      view.rerender({ messages: thread });
      expect(view.current.windowedMessages.length).toBeLessThanOrEqual(120);
      expect(scroller.scrollTop).toBe(scroller.bottom);
    }
    expect(view.current.windowedMessages.at(-1)?.id).toBe("step299");
  });

  it("holds the reader's rows and grows the window once they have scrolled away", () => {
    const view = mount({ messages: rows(300) });
    view.act(() => view.current.scrollHandlers.onWheel({ deltaY: -40 } as never));
    scroller.scrollTop = 2_000;
    for (let total = 301; total <= 900; total++) view.rerender({ messages: rows(total) });
    expect(view.current.hiddenCount).toBe(180);
    expect(view.current.windowedMessages).toHaveLength(720);
    expect(scroller.scrollTop).toBe(2_000);
  });

  it("slides back to the latest window when the reader returns to the bottom", () => {
    const view = mount({ messages: rows(300) });
    view.act(() => view.current.showEarlier());
    view.rerender({ messages: rows(301) });
    expect(view.current.hiddenCount).toBe(60);

    view.act(() => {
      scroller.scrollTop = scroller.bottom;
      view.current.scrollHandlers.onScroll();
    });
    expect(view.current.following).toBe(true);
    expect(view.current.hiddenCount).toBe(181);
    expect(scroller.scrollTop).toBe(scroller.bottom);
  });

  it("shows the tail of a thread that shrinks under the window, following or not", () => {
    const view = mount({ messages: rows(300) });
    view.rerender({ messages: rows(400) });
    view.rerender({ messages: rows(150) });
    expect(view.current.hiddenCount).toBe(30);
    expect(view.current.windowedMessages).toHaveLength(120);

    view.act(() => press("PageUp"));
    view.rerender({ messages: rows(20) });
    expect(view.current.hiddenCount).toBe(0);
    expect(view.current.windowedMessages).toHaveLength(20);
  });

  it("re-tails a following window when the thread shrinks but still reaches past its start", () => {
    const view = mount({ messages: rows(300) });
    view.rerender({ messages: rows(620) });
    expect(view.current.hiddenCount).toBe(500);

    const branch: Row[] = [...rows(450), { id: "ask", role: "user" }, ...rows(109, 2_000)];
    view.rerender({ messages: branch });
    expect(view.current.hiddenCount).toBe(440);
    expect(view.current.windowedMessages).toHaveLength(120);
    expect(view.current.windowedMessages.map((row) => row.id)).toContain("ask");
    expect(scroller.scrollTop).toBe(scroller.bottom);

    view.act(() => press("PageUp"));
    view.rerender({ messages: rows(500) });
    expect(view.current.hiddenCount).toBe(440);
  });

  it("shows earlier rows without moving the row under the reader", () => {
    const view = mount({ messages: rows(300) });
    scroller.scrollTop = 1_000;
    view.act(() => view.current.showEarlier());
    expect(view.current.windowedMessages[0]?.id).toBe("m60");
    expect(scroller.scrollTop).toBe(1_000 + 120 * ROW);
    expect(view.current.following).toBe(false);
  });

  it("keeps the reader's row in place when an older page arrives from the server", () => {
    const view = mount({ messages: rows(50, 100) });
    scroller.scrollTop = 300;
    view.act(() => view.current.loadOlder());
    expect(dispatched).toEqual([{ type: "loadOlderMessages", threadId: "thread" }]);
    expect(view.current.following).toBe(false);

    store.state.loadingOlder = { thread: true };
    view.rerender({});
    expect(view.current.olderPending).toBe(true);

    store.state.loadingOlder = {};
    view.rerender({ messages: [...rows(50, 50), ...rows(50, 100)] });
    expect(view.current.olderPending).toBe(false);
    expect(scroller.scrollTop).toBe(300 + 50 * ROW);
  });

  it("drops a height capture taken in the thread the reader left", () => {
    const view = mount({ messages: rows(50, 100) });
    scroller.scrollTop = 300;
    view.act(() => view.current.loadOlder());
    view.rerender({ threadId: "other", messages: rows(80, 500) });
    expect(scroller.scrollTop).toBe(300);
  });

  it("drops the capture on a switch even when the next thread opens on the same first row", () => {
    const view = mount({ messages: rows(50, 100) });
    scroller.scrollTop = 300;
    view.act(() => view.current.loadOlder());
    view.rerender({ threadId: "other" });
    view.rerender({ threadId: "thread", messages: [...rows(50, 50), ...rows(50, 100)] });
    expect(scroller.scrollTop).toBe(300);
  });

  it("opens a bounded window around a search result and pages forward from it", () => {
    store.state.focusMessage = { threadId: "thread", messageId: "m10", nonce: 1, consumed: false };
    const view = mount({ messages: rows(300) });
    expect(view.current.windowedMessages.map((row) => row.id)).toContain("m10");
    expect(view.current.windowedMessages).toHaveLength(120);
    expect(view.current.laterCount).toBe(180);
    expect(view.current.following).toBe(false);

    view.act(() => view.current.showLater());
    expect(view.current.laterCount).toBe(60);
  });

  it("keeps a search result's window when the reader scrolls to its end", () => {
    store.state.focusMessage = { threadId: "thread", messageId: "m10", nonce: 1, consumed: false };
    const view = mount({ messages: rows(300) });
    view.act(() => {
      scroller.scrollTop = scroller.bottom;
      view.current.scrollHandlers.onScroll();
    });
    expect(view.current.following).toBe(true);
    view.rerender({ messages: rows(301) });
    expect(view.current.windowedMessages[0]?.id).toBe("m0");
    expect(view.current.laterCount).toBe(181);
  });

  it("jumps back to the latest rows and resumes following", () => {
    const view = mount({ messages: rows(300) });
    view.act(() => view.current.showEarlier());
    expect(view.current.following).toBe(false);

    view.act(() => view.current.jumpToLatest());
    expect(view.current.following).toBe(true);
    expect(view.current.hiddenCount).toBe(180);
    expect(scroller.calls.at(-1)).toEqual({ top: 120 * ROW, behavior: "smooth" });
  });

  it("keeps following when ArrowUp lands outside the transcript, is already handled, or has nothing to scroll", () => {
    const view = mount({ messages: rows(30) });
    const sectionHeader = new Node();
    view.act(() => press("ArrowUp", sectionHeader, { altKey: true }));
    view.act(() => press("ArrowUp", sectionHeader));
    expect(view.current.following).toBe(true);
    view.act(() => press("ArrowUp", page.body, { defaultPrevented: true }));
    expect(view.current.following).toBe(true);
    const row = new Node();
    scroller.inside.add(row);
    view.act(() => press("ArrowUp", row));
    expect(view.current.following).toBe(false);
  });

  it("keeps following on ArrowUp when the transcript is too short to scroll", () => {
    const view = mount({ messages: rows(3) });
    view.act(() => press("ArrowUp"));
    view.act(() => press("PageUp"));
    expect(view.current.following).toBe(true);
  });

  it("re-arms following when another bot or room opens", () => {
    const view = mount({ messages: rows(30) });
    view.act(() => press("PageUp"));
    expect(view.current.following).toBe(false);
    view.rerender({ ownerId: "other-bot", threadId: "other", messages: rows(30, 100) });
    expect(view.current.following).toBe(true);
  });

  const sendAfterScrollingUp = (distance: number, sentHeight = ROW) => {
    const view = mount({ messages: rows(30) });
    view.act(() => view.current.scrollHandlers.onWheel({ deltaY: -40 } as never));
    scroller.scrollTop = scroller.bottom - distance;
    const reading = scroller.scrollTop;
    scroller.tall.set("optimistic-send-1", sentHeight);
    view.rerender({ messages: [...rows(30), { id: "optimistic-send-1", role: "user" }] });
    return { view, reading };
  };

  it("shows the newest message when the person sends from a little above it", () => {
    const { view } = sendAfterScrollingUp(300);
    expect(view.current.following).toBe(true);
    expect(scroller.scrollTop).toBe(scroller.bottom);
  });

  it("keeps the reader's place when they send from far above the newest message, and leaves the jump control up", () => {
    const { view, reading } = sendAfterScrollingUp(900);
    expect(view.current.following).toBe(false);
    expect(scroller.scrollTop).toBe(reading);
    expect(view.current.windowedMessages.at(-1)?.id).toBe("optimistic-send-1");
    view.rerender({ messages: [...rows(30), { id: "m-send-1", role: "user" }, { id: "reply", role: "bot" }] });
    expect(view.current.following).toBe(false);
    expect(scroller.scrollTop).toBe(reading);
  });

  it("measures how far up the reader was without the sent message's own height", () => {
    const near = sendAfterScrollingUp(FAR_FROM_LATEST_PX - ROW, 1_200);
    expect(near.view.current.following).toBe(true);
    expect(scroller.scrollTop).toBe(scroller.bottom);
  });

  it("measures how far up the reader was without the room left for the composer", () => {
    scroller.transcript.pad = 300;
    const far = sendAfterScrollingUp(FAR_FROM_LATEST_PX + ROW);
    expect(far.view.current.following).toBe(false);
    expect(scroller.scrollTop).toBe(far.reading);
  });

  it("goes to the newest message when a send from another chat of the same dog is waiting there", () => {
    const view = mount({ messages: rows(30) });
    view.act(() => view.current.scrollHandlers.onWheel({ deltaY: -40 } as never));
    scroller.scrollTop = 100;
    view.rerender({ threadId: "other", messages: [...rows(30, 100), { id: "optimistic-waiting", role: "user" }] });
    expect(view.current.following).toBe(true);
    expect(scroller.scrollTop).toBe(scroller.bottom);
  });

  it("keeps a search result's window when the person sends from far above the newest message", () => {
    const view = mount({ messages: rows(300) });
    store.state.focusMessage = { threadId: "thread", messageId: "m10", nonce: 1, consumed: false };
    view.rerender({});
    expect(view.current.following).toBe(false);
    const shown = view.current.windowedMessages.map((row) => row.id);
    scroller.scrollTop = 200;
    view.rerender({ messages: [...rows(300), { id: "optimistic-send-2", role: "user" }] });
    expect(view.current.following).toBe(false);
    expect(view.current.laterCount).toBeGreaterThan(0);
    expect(view.current.windowedMessages.map((row) => row.id)).toEqual(shown);
    expect(scroller.scrollTop).toBe(200);
  });

  it("shows the person's message when they send from a search result at the newest end", () => {
    const view = mount({ messages: rows(300) });
    store.state.focusMessage = { threadId: "thread", messageId: "m298", nonce: 1, consumed: false };
    view.rerender({});
    expect(view.current.following).toBe(false);
    expect(view.current.laterCount).toBe(0);
    scroller.scrollTop = scroller.bottom - ROW;
    view.rerender({ messages: [...rows(300), { id: "optimistic-send-3", role: "user" }] });
    expect(view.current.following).toBe(true);
    expect(view.current.windowedMessages.at(-1)?.id).toBe("optimistic-send-3");
    expect(scroller.scrollTop).toBe(scroller.bottom);
  });

  it("does not move a reader who scrolled up when the dog's reply or the confirmed send arrives", () => {
    const view = mount({ messages: rows(30) });
    view.act(() => view.current.scrollHandlers.onWheel({ deltaY: -40 } as never));
    scroller.scrollTop = 200;
    view.rerender({ messages: [...rows(30), { id: "reply", role: "bot" }] });
    view.rerender({ messages: [...rows(30), { id: "reply", role: "bot" }, { id: "sent", role: "user" }] });
    expect(view.current.following).toBe(false);
    expect(scroller.scrollTop).toBe(200);
  });

  const sent = [...rows(10), { id: "optimistic-ask", role: "user" as const }];
  const grow = (view: ReturnType<typeof mount>, id: string, height: number) => {
    scroller.tall.set(id, height);
    view.act(() => growth.forEach((onGrow) => onGrow()));
  };

  it("stops following once a long reply's first line reaches the top edge, and keeps that line still while the rest streams", () => {
    scroller.inset = 52;
    const view = mount({ messages: sent });
    view.rerender({ messages: [...sent, { id: "reply", role: "bot" }] });
    grow(view, "reply", 120);
    expect(view.current.following).toBe(true);
    expect(scroller.scrollTop).toBe(scroller.bottom);

    grow(view, "reply", 900);
    expect(view.current.following).toBe(false);
    const firstLine = scroller.topOf("reply") - scroller.scrollTop;
    expect(firstLine).toBe(52);
    for (const height of [1_200, 1_600, 2_400]) {
      grow(view, "reply", height);
      expect(scroller.topOf("reply") - scroller.scrollTop).toBe(firstLine);
    }
    expect(scroller.bottom - scroller.scrollTop).toBeGreaterThan(0);
  });

  it("follows past the long reply's start once the person asks for the latest again", () => {
    scroller.inset = 52;
    const view = mount({ messages: sent });
    view.rerender({ messages: [...sent, { id: "reply", role: "bot" }] });
    grow(view, "reply", 900);
    expect(view.current.following).toBe(false);
    view.act(() => view.current.jumpToLatest());
    expect(view.current.following).toBe(true);
    grow(view, "reply", 1_400);
    expect(view.current.following).toBe(true);
    expect(scroller.scrollTop).toBe(scroller.bottom);
  });

  it("holds a long reply that lands whole at its first line", () => {
    const view = mount({ messages: sent });
    scroller.tall.set("reply", 1_000);
    view.rerender({ messages: [...sent, { id: "reply", role: "bot" }] });
    expect(view.current.following).toBe(false);
    expect(scroller.scrollTop).toBe(scroller.topOf("reply"));
  });

  it("keeps following a short reply to the bottom without moving the rows above it", () => {
    const view = mount({ messages: sent });
    const above = sent.map((row) => scroller.topOf(row.id));
    view.rerender({ messages: [...sent, { id: "reply", role: "bot" }] });
    for (const height of [60, 120, 200, 300]) {
      grow(view, "reply", height);
      expect(view.current.following).toBe(true);
      expect(scroller.scrollTop).toBe(scroller.bottom);
      expect(sent.map((row) => scroller.topOf(row.id))).toEqual(above);
    }
  });

  it("opens on the bottom of a long last reply and keeps following it", () => {
    scroller.tall.set("long", 1_500);
    const view = mount({ messages: [...rows(10), { id: "long", role: "bot" }] });
    expect(view.current.following).toBe(true);
    expect(scroller.scrollTop).toBe(scroller.bottom);
    grow(view, "long", 1_700);
    expect(view.current.following).toBe(true);
    expect(scroller.scrollTop).toBe(scroller.bottom);
  });

  it("never holds the person's own long message", () => {
    const view = mount({ messages: rows(10) });
    scroller.tall.set("optimistic-paste", 1_200);
    view.rerender({ messages: [...rows(10), { id: "optimistic-paste", role: "user" }] });
    expect(view.current.following).toBe(true);
    expect(scroller.scrollTop).toBe(scroller.bottom);
  });

  it("keeps the chat at the bottom with nothing blank below a send while a short reply lands under it, and shows a long reply from its first line", () => {
    scroller.inset = 52;
    const ask = { id: "optimistic-s1", role: "user" as const, sendId: "s1" };
    const view = mount({ messages: rows(30) });
    view.rerender({ messages: [...rows(30), ask] });
    expect(view.current.following).toBe(true);
    expect(scroller.scrollTop).toBe(scroller.bottom);
    const thread = [...rows(30), { ...ask, id: "m-s1" }, { id: "reply", role: "bot" as const }];
    view.rerender({ messages: thread });
    grow(view, "reply", 120);
    expect(view.current.following).toBe(true);
    expect(scroller.scrollTop).toBe(scroller.bottom);
    grow(view, "reply", 900);
    expect(view.current.following).toBe(false);
    expect(scroller.topOf("reply") - scroller.scrollTop).toBe(52);
  });

  const sendWhileHeldAtTheReplysStart = (replyHeight: number) => {
    scroller.inset = 52;
    const view = mount({ messages: sent });
    view.rerender({ messages: [...sent, { id: "reply", role: "bot" }] });
    grow(view, "reply", replyHeight);
    expect(view.current.following).toBe(false);
    const reading = scroller.scrollTop;
    view.rerender({ messages: [...sent, { id: "reply", role: "bot" }, { id: "optimistic-more", role: "user" }] });
    return { view, reading };
  };

  it("keeps the reader's place when they send while reading a long reply that runs far below", () => {
    const { view, reading } = sendWhileHeldAtTheReplysStart(1_600);
    expect(view.current.following).toBe(false);
    expect(scroller.scrollTop).toBe(reading);
    grow(view, "reply", 2_400);
    expect(scroller.scrollTop).toBe(reading);
  });

  it("goes to the newest message when they send with only a little of the reply below", () => {
    const { view } = sendWhileHeldAtTheReplysStart(600);
    expect(view.current.following).toBe(true);
    expect(scroller.scrollTop).toBe(scroller.bottom);
  });

  it("stays at the newest message when they send while a reply streams under them", () => {
    const view = mount({ messages: sent });
    view.rerender({ messages: [...sent, { id: "reply", role: "bot" }] });
    grow(view, "reply", 120);
    view.rerender({ messages: [...sent, { id: "reply", role: "bot" }, { id: "optimistic-more", role: "user" }] });
    grow(view, "reply", 900);
    expect(view.current.following).toBe(true);
    expect(scroller.scrollTop).toBe(scroller.bottom);
  });

  it("watches the transcript for growth only while it is on screen", () => {
    const view = mount({ messages: rows(10), transcriptShown: false });
    expect(observers).toBe(0);
    view.rerender({ transcriptShown: true });
    expect(observers).toBe(1);
  });
});
