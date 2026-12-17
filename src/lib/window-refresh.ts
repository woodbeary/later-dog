export const OUT_OF_SIGHT_MS = 30_000;
export const OUT_OF_FOCUS_MS = 2 * 60_000;
export const UNTOUCHED_MS = 10 * 60_000;
export const LOOK_EVERY_MS = 15_000;
export const TRIED_KEY = "laterdog-window-refresh";
export const LEFT_KEY = "laterdog-window-refresh-left";

const TOUCHES = ["pointerdown", "keydown", "wheel", "touchstart"] as const;

export interface WindowUse {
  hiddenForMs: number | null;
  unfocusedForMs: number | null;
  untouchedForMs: number;
  held: boolean;
  filling: boolean;
}

export type NobodyWhy = "out-of-sight" | "out-of-focus" | "untouched";

export function whyNobodyIsUsing(use: WindowUse): NobodyWhy | null {
  if (use.held || use.filling) return null;
  if (use.hiddenForMs !== null && use.hiddenForMs >= OUT_OF_SIGHT_MS) return "out-of-sight";
  if (use.unfocusedForMs !== null && use.unfocusedForMs >= OUT_OF_FOCUS_MS) return "out-of-focus";
  return use.untouchedForMs >= UNTOUCHED_MS ? "untouched" : null;
}

export function nobodyIsUsing(use: WindowUse): boolean {
  return whyNobodyIsUsing(use) !== null;
}

export interface WindowLeft {
  from: string;
  to: string;
  why: NobodyWhy;
  waitedMs: number;
}

export interface WindowArrival extends WindowLeft {
  reached: boolean;
}

const WHYS: readonly string[] = ["out-of-sight", "out-of-focus", "untouched"];

export function readLeft(saved: string | null): WindowLeft | null {
  if (!saved) return null;
  try {
    const left = JSON.parse(saved) as Partial<WindowLeft> | null;
    if (!left || typeof left.from !== "string" || typeof left.to !== "string" || typeof left.waitedMs !== "number" || !Number.isFinite(left.waitedMs)) return null;
    if (typeof left.why !== "string" || !WHYS.includes(left.why)) return null;
    return { from: left.from, to: left.to, why: left.why, waitedMs: Math.max(0, left.waitedMs) };
  } catch {
    return null;
  }
}

export function loadedWindow(doc: Pick<Document, "querySelector">, origin: string): string | null {
  const source = doc.querySelector('script[type="module"][src]')?.getAttribute("src");
  if (!source) return null;
  try {
    const { pathname } = new URL(source, origin);
    return pathname.startsWith("/assets/") ? pathname : null;
  } catch {
    return null;
  }
}

interface Field {
  value?: unknown;
  isContentEditable?: boolean;
  textContent?: string | null;
  closest: (selector: string) => unknown;
}

export function fillingAForm(doc: { querySelector: (selector: string) => unknown; activeElement: unknown }): boolean {
  if (doc.querySelector('[role="dialog"], [role="alertdialog"]')) return true;
  const field = doc.activeElement as Field | null;
  if (!field || typeof field.closest !== "function" || field.closest("[data-composer-surface]")) return false;
  if (typeof field.value === "string") return field.value.length > 0;
  return field.isContentEditable === true && (field.textContent ?? "").length > 0;
}

export interface WindowRefreshPlatform {
  loaded: string | null;
  use: () => WindowUse;
  reload: () => void;
  tried: { get: () => string | null; set: (entry: string) => void };
  left: { take: () => WindowLeft | null; leave: (left: WindowLeft) => void };
  now: () => number;
  every: (ms: number, look: () => void) => () => void;
}

export interface WindowRefresh {
  serves: (entry: string | undefined) => void;
  look: () => boolean;
  behind: () => boolean;
}

export function createWindowRefresh(platform: WindowRefreshPlatform, arrived: (arrival: WindowArrival) => void = () => {}): WindowRefresh {
  let served: string | null = null;
  let behindSince: number | null = null;
  let stop: (() => void) | null = null;
  const left = platform.left.take();
  if (left && platform.loaded) arrived({ ...left, reached: platform.loaded === left.to });
  const behind = () => Boolean(served && platform.loaded && served !== platform.loaded && platform.tried.get() !== served);
  const rest = () => {
    stop?.();
    stop = null;
  };
  const look = () => {
    if (!behind()) {
      rest();
      return false;
    }
    const why = whyNobodyIsUsing(platform.use());
    if (!why) return false;
    platform.tried.set(served!);
    platform.left.leave({ from: platform.loaded!, to: served!, why, waitedMs: platform.now() - (behindSince ?? platform.now()) });
    rest();
    platform.reload();
    return true;
  };
  return {
    serves(entry) {
      served = entry ?? null;
      if (!behind()) {
        behindSince = null;
        return rest();
      }
      behindSince ??= platform.now();
      stop ??= platform.every(LOOK_EVERY_MS, look);
    },
    look,
    behind,
  };
}

export function howLong(now: () => number): (so: boolean) => number | null {
  let since: number | null = null;
  return (so) => {
    if (!so) {
      since = null;
      return null;
    }
    since ??= now();
    return now() - since;
  };
}

export function browserPlatform(win: Window, doc: Document, held: () => boolean): WindowRefreshPlatform {
  const now = () => Date.now();
  let touchedAt = now();
  const hiddenFor = howLong(now);
  const unfocusedFor = howLong(now);
  const hidden = () => hiddenFor(doc.visibilityState === "hidden");
  const unfocused = () => unfocusedFor(!doc.hasFocus());
  hidden();
  unfocused();
  for (const touch of TOUCHES) win.addEventListener(touch, () => { touchedAt = now(); }, { capture: true, passive: true });
  doc.addEventListener("visibilitychange", hidden);
  win.addEventListener("blur", unfocused);
  win.addEventListener("focus", unfocused);
  return {
    loaded: loadedWindow(doc, win.location.origin),
    use: () => ({ hiddenForMs: hidden(), unfocusedForMs: unfocused(), untouchedForMs: now() - touchedAt, held: held(), filling: fillingAForm(doc) }),
    reload: () => win.location.reload(),
    tried: {
      get: () => { try { return win.sessionStorage.getItem(TRIED_KEY); } catch { return null; } },
      set: (entry) => { try { win.sessionStorage.setItem(TRIED_KEY, entry); } catch {} },
    },
    left: {
      take: () => {
        try {
          const saved = win.sessionStorage.getItem(LEFT_KEY);
          win.sessionStorage.removeItem(LEFT_KEY);
          return readLeft(saved);
        } catch {
          return null;
        }
      },
      leave: (left) => { try { win.sessionStorage.setItem(LEFT_KEY, JSON.stringify(left)); } catch {} },
    },
    now,
    every: (ms, look) => {
      const timer = win.setInterval(look, ms);
      return () => win.clearInterval(timer);
    },
  };
}

let own: WindowRefresh | null = null;

export function startWindowRefresh(reloadWouldCut: () => boolean, arrived?: (arrival: WindowArrival) => void): WindowRefresh | null {
  if (typeof window === "undefined" || typeof document === "undefined") return null;
  own ??= createWindowRefresh(browserPlatform(window, document, reloadWouldCut), arrived);
  return own;
}

export function windowRefresh(): WindowRefresh | null {
  return own;
}
