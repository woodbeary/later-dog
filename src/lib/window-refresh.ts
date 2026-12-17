export const OUT_OF_SIGHT_MS = 30_000;
export const OUT_OF_FOCUS_MS = 2 * 60_000;
export const UNTOUCHED_MS = 10 * 60_000;
export const LOOK_EVERY_MS = 15_000;
export const TRIED_KEY = "laterdog-window-refresh";

const TOUCHES = ["pointerdown", "keydown", "wheel", "touchstart"] as const;

export interface WindowUse {
  hiddenForMs: number | null;
  unfocusedForMs: number | null;
  untouchedForMs: number;
  held: boolean;
  filling: boolean;
}

export function nobodyIsUsing(use: WindowUse): boolean {
  if (use.held || use.filling) return false;
  if (use.hiddenForMs !== null && use.hiddenForMs >= OUT_OF_SIGHT_MS) return true;
  if (use.unfocusedForMs !== null && use.unfocusedForMs >= OUT_OF_FOCUS_MS) return true;
  return use.untouchedForMs >= UNTOUCHED_MS;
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
  every: (ms: number, look: () => void) => () => void;
}

export interface WindowRefresh {
  serves: (entry: string | undefined) => void;
  look: () => boolean;
  behind: () => boolean;
}

export function createWindowRefresh(platform: WindowRefreshPlatform): WindowRefresh {
  let served: string | null = null;
  let stop: (() => void) | null = null;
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
    if (!nobodyIsUsing(platform.use())) return false;
    platform.tried.set(served!);
    rest();
    platform.reload();
    return true;
  };
  return {
    serves(entry) {
      served = entry ?? null;
      if (!behind()) return rest();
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
    every: (ms, look) => {
      const timer = win.setInterval(look, ms);
      return () => win.clearInterval(timer);
    },
  };
}

let own: WindowRefresh | null = null;

export function startWindowRefresh(reloadWouldCut: () => boolean): WindowRefresh | null {
  if (typeof window === "undefined" || typeof document === "undefined") return null;
  own ??= createWindowRefresh(browserPlatform(window, document, reloadWouldCut));
  return own;
}

export function windowRefresh(): WindowRefresh | null {
  return own;
}
