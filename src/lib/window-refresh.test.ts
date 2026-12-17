import { describe, expect, it } from "vitest";
import { createWindowRefresh, fillingAForm, howLong, loadedWindow, LOOK_EVERY_MS, nobodyIsUsing, OUT_OF_FOCUS_MS, OUT_OF_SIGHT_MS, UNTOUCHED_MS, type WindowUse } from "./window-refresh";

const inUse: WindowUse = { hiddenForMs: null, unfocusedForMs: null, untouchedForMs: 0, held: false, filling: false };

function harness(loaded: string | null = "/assets/index-A.js") {
  const seen = { reloads: 0, tried: null as string | null, looking: 0, use: { ...inUse } };
  let tick: (() => void) | null = null;
  const refresh = createWindowRefresh({
    loaded,
    use: () => seen.use,
    reload: () => { seen.reloads += 1; },
    tried: { get: () => seen.tried, set: (entry) => { seen.tried = entry; } },
    every: (ms, look) => {
      expect(ms).toBe(LOOK_EVERY_MS);
      seen.looking += 1;
      tick = look;
      return () => { seen.looking -= 1; tick = null; };
    },
  });
  return { refresh, seen, tick: () => tick?.() };
}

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
