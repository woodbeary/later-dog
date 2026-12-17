import { describe, expect, it } from "vitest";
import { createWindowRefresh, fillingAForm, howLong, loadedWindow, LOOK_EVERY_MS, nobodyIsUsing, OUT_OF_FOCUS_MS, OUT_OF_SIGHT_MS, readLeft, UNTOUCHED_MS, whyNobodyIsUsing, type WindowArrival, type WindowLeft, type WindowUse } from "./window-refresh";

const inUse: WindowUse = { hiddenForMs: null, unfocusedForMs: null, untouchedForMs: 0, held: false, filling: false };

function harness(loaded: string | null = "/assets/index-A.js", leftBefore: WindowLeft | null = null) {
  const seen = { reloads: 0, tried: null as string | null, looking: 0, use: { ...inUse }, now: 1_000_000, left: null as WindowLeft | null, arrivals: [] as WindowArrival[] };
  let tick: (() => void) | null = null;
  const refresh = createWindowRefresh({
    loaded,
    use: () => seen.use,
    reload: () => { seen.reloads += 1; },
    tried: { get: () => seen.tried, set: (entry) => { seen.tried = entry; } },
    left: { take: () => leftBefore, leave: (left) => { seen.left = left; } },
    now: () => seen.now,
    every: (ms, look) => {
      expect(ms).toBe(LOOK_EVERY_MS);
      seen.looking += 1;
      tick = look;
      return () => { seen.looking -= 1; tick = null; };
    },
  }, (arrival) => { seen.arrivals.push(arrival); });
  return { refresh, seen, tick: () => tick?.() };
}

describe("the word a window leaves when it reloads itself", () => {
  it("says which code it left, which it went for, why nobody was using it and how long it had been behind", () => {
    const h = harness();
    h.refresh.serves("/assets/index-B.js");
    h.seen.now += 95_000;
    h.refresh.serves("/assets/index-B.js");
    h.seen.now += 40_000;
    h.seen.use = { ...inUse, unfocusedForMs: OUT_OF_FOCUS_MS };
    expect(h.refresh.look()).toBe(true);
    expect(h.seen.left).toEqual({ from: "/assets/index-A.js", to: "/assets/index-B.js", why: "out-of-focus", waitedMs: 135_000 });
    expect(h.seen.arrivals).toEqual([]);
  });

  it("starts the wait again when the home goes back to the code the window runs", () => {
    const h = harness();
    h.refresh.serves("/assets/index-B.js");
    h.seen.now += 60_000;
    h.refresh.serves("/assets/index-A.js");
    h.seen.now += 60_000;
    h.refresh.serves("/assets/index-C.js");
    h.seen.now += 5_000;
    h.seen.use = { ...inUse, hiddenForMs: OUT_OF_SIGHT_MS };
    expect(h.refresh.look()).toBe(true);
    expect(h.seen.left).toMatchObject({ to: "/assets/index-C.js", why: "out-of-sight", waitedMs: 5_000 });
  });

  it("is read once on the next load, which says whether the newer code was reached", () => {
    const left: WindowLeft = { from: "/assets/index-A.js", to: "/assets/index-B.js", why: "untouched", waitedMs: 600_000 };
    expect(harness("/assets/index-B.js", left).seen.arrivals).toEqual([{ ...left, reached: true }]);
    expect(harness("/assets/index-A.js", left).seen.arrivals).toEqual([{ ...left, reached: false }]);
    expect(harness("/assets/index-B.js").seen.arrivals).toEqual([]);
    expect(harness(null, left).seen.arrivals).toEqual([]);
  });

  it("is ignored when it is not what a window writes", () => {
    const left = { from: "/assets/index-A.js", to: "/assets/index-B.js", why: "untouched", waitedMs: 12 };
    expect(readLeft(JSON.stringify(left))).toEqual(left);
    expect(readLeft(JSON.stringify({ ...left, waitedMs: -4 }))).toEqual({ ...left, waitedMs: 0 });
    for (const junk of [null, "", "{", "null", "[]", JSON.stringify({ ...left, why: "bored" }), JSON.stringify({ ...left, to: 7 }), JSON.stringify({ ...left, waitedMs: "long" })]) expect(readLeft(junk)).toBeNull();
  });

  it("names the first reason that holds: out of sight, then out of focus, then untouched", () => {
    expect(whyNobodyIsUsing(inUse)).toBeNull();
    expect(whyNobodyIsUsing({ ...inUse, hiddenForMs: OUT_OF_SIGHT_MS, unfocusedForMs: OUT_OF_FOCUS_MS, untouchedForMs: UNTOUCHED_MS })).toBe("out-of-sight");
    expect(whyNobodyIsUsing({ ...inUse, unfocusedForMs: OUT_OF_FOCUS_MS, untouchedForMs: UNTOUCHED_MS })).toBe("out-of-focus");
    expect(whyNobodyIsUsing({ ...inUse, untouchedForMs: UNTOUCHED_MS })).toBe("untouched");
    expect(whyNobodyIsUsing({ ...inUse, untouchedForMs: UNTOUCHED_MS, held: true })).toBeNull();
    expect(whyNobodyIsUsing({ ...inUse, hiddenForMs: OUT_OF_SIGHT_MS, filling: true })).toBeNull();
  });
});

describe("when nobody is using the window", () => {
  it("is once it has been out of sight, out of focus or untouched for a while", () => {
    expect(nobodyIsUsing(inUse)).toBe(false);
    expect(nobodyIsUsing({ ...inUse, hiddenForMs: OUT_OF_SIGHT_MS - 1 })).toBe(false);
    expect(nobodyIsUsing({ ...inUse, hiddenForMs: OUT_OF_SIGHT_MS })).toBe(true);
    expect(nobodyIsUsing({ ...inUse, unfocusedForMs: OUT_OF_FOCUS_MS - 1 })).toBe(false);
    expect(nobodyIsUsing({ ...inUse, unfocusedForMs: OUT_OF_FOCUS_MS })).toBe(true);
    expect(nobodyIsUsing({ ...inUse, untouchedForMs: UNTOUCHED_MS - 1 })).toBe(false);
    expect(nobodyIsUsing({ ...inUse, untouchedForMs: UNTOUCHED_MS })).toBe(true);
  });

  it("is never while dictation is held or a form is being filled, however long the window has been out of sight", () => {
    const away = { ...inUse, hiddenForMs: OUT_OF_SIGHT_MS * 100, unfocusedForMs: OUT_OF_FOCUS_MS * 100, untouchedForMs: UNTOUCHED_MS * 100 };
    expect(nobodyIsUsing({ ...away, held: true })).toBe(false);
    expect(nobodyIsUsing({ ...away, filling: true })).toBe(false);
    expect(nobodyIsUsing(away)).toBe(true);
  });
});

describe("how long the window has been out of sight or out of focus", () => {
  it("counts from the first look that finds it so, whether or not the browser said when it began, and starts over once it ends", () => {
    let now = 1_000;
    const unfocusedFor = howLong(() => now);
    expect(unfocusedFor(false)).toBeNull();
    expect(unfocusedFor(true)).toBe(0);
    now += 45_000;
    expect(unfocusedFor(true)).toBe(45_000);
    expect(unfocusedFor(false)).toBeNull();
    now += 5_000;
    expect(unfocusedFor(true)).toBe(0);
  });
});

describe("the window code a page runs", () => {
  const doc = (source: string | null) => ({ querySelector: () => (source === null ? null : { getAttribute: () => source }) }) as unknown as Pick<Document, "querySelector">;

  it("is named by the page's own built script, with or without its origin", () => {
    expect(loadedWindow(doc("/assets/index-A.js"), "https://home.example")).toBe("/assets/index-A.js");
    expect(loadedWindow(doc("https://home.example/assets/index-A.js"), "https://home.example")).toBe("/assets/index-A.js");
  });

  it("is unknown for a page served from source", () => {
    expect(loadedWindow(doc("/src/main.tsx"), "http://localhost:5173")).toBeNull();
    expect(loadedWindow(doc(null), "http://localhost:5173")).toBeNull();
  });
});

describe("a form being filled", () => {
  const field = (over: Record<string, unknown>, inComposer = false) => ({ closest: () => (inComposer ? {} : null), ...over });
  const page = (activeElement: unknown, dialog = false) => ({ querySelector: () => (dialog ? {} : null), activeElement });

  it("is an open dialog, or a field with something typed in it", () => {
    expect(fillingAForm(page(null, true))).toBe(true);
    expect(fillingAForm(page(field({ value: "sk-" })))).toBe(true);
    expect(fillingAForm(page(field({ isContentEditable: true, textContent: "half a note" })))).toBe(true);
  });

  it("is not an empty field, a button, or the composer, whose draft is kept", () => {
    expect(fillingAForm(page(field({ value: "" })))).toBe(false);
    expect(fillingAForm(page(field({})))).toBe(false);
    expect(fillingAForm(page(field({ value: "a long message" }, true)))).toBe(false);
    expect(fillingAForm(page(null))).toBe(false);
  });
});

describe("a window that learns its home serves newer window code", () => {
  it("does nothing while the home serves the code it runs, or says nothing", () => {
    const { refresh, seen } = harness();
    refresh.serves("/assets/index-A.js");
    refresh.serves(undefined);
    expect(refresh.behind()).toBe(false);
    expect(seen.looking).toBe(0);
    expect(seen.reloads).toBe(0);
  });

  it("keeps the person's window as it is while they use it, and reloads once nobody does", () => {
    const { refresh, seen, tick } = harness();
    refresh.serves("/assets/index-B.js");
    expect(refresh.behind()).toBe(true);
    expect(seen.looking).toBe(1);
    tick();
    expect(seen.reloads).toBe(0);
    seen.use = { ...inUse, hiddenForMs: OUT_OF_SIGHT_MS };
    tick();
    expect(seen.reloads).toBe(1);
    expect(seen.tried).toBe("/assets/index-B.js");
    expect(seen.looking).toBe(0);
  });

  it("looks on one timer however often the home says so", () => {
    const { refresh, seen } = harness();
    refresh.serves("/assets/index-B.js");
    refresh.serves("/assets/index-B.js");
    refresh.serves("/assets/index-C.js");
    expect(seen.looking).toBe(1);
  });

  it("stops looking when the home goes back to the code the window runs", () => {
    const { refresh, seen } = harness();
    refresh.serves("/assets/index-B.js");
    refresh.serves("/assets/index-A.js");
    expect(seen.looking).toBe(0);
    expect(refresh.look()).toBe(false);
  });

  it("reloads only once for the same code, so a page that still loads the old code is left alone", () => {
    const { refresh, seen } = harness();
    seen.tried = "/assets/index-B.js";
    seen.use = { ...inUse, hiddenForMs: OUT_OF_SIGHT_MS };
    refresh.serves("/assets/index-B.js");
    expect(refresh.behind()).toBe(false);
    expect(seen.looking).toBe(0);
    refresh.serves("/assets/index-C.js");
    expect(refresh.look()).toBe(true);
    expect(seen.reloads).toBe(1);
  });

  it("leaves a page served from source alone", () => {
    const { refresh, seen } = harness(null);
    seen.use = { ...inUse, hiddenForMs: OUT_OF_SIGHT_MS };
    refresh.serves("/assets/index-B.js");
    expect(refresh.look()).toBe(false);
    expect(seen.reloads).toBe(0);
  });
});
