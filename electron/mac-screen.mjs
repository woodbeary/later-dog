import { ENGINE_VERSION } from "./mac-screen-engine.mjs";

export const SCREEN_PATH = "/api/computer-screens/";
export const SCREEN_RETRY_MS = Object.freeze([1000, 3000, 10_000, 30_000, 60_000]);
const OPEN = 1;
export const WAKE_CHECK_MS = 5000;
export const SLEPT_AFTER_MS = 30_000;
const NOT_READY = Object.freeze({ screen: false, need: null });
const ASKABLE = new Set(["screen", "control", "screen-and-control"]);

export function createMacScreen({
  headers = async () => ({}), WebSocket: Socket = globalThis.WebSocket, engine, clock = globalThis, retryMs = SCREEN_RETRY_MS,
  now = () => Date.now(), wakeCheckMs = WAKE_CHECK_MS, sleptAfterMs = SLEPT_AFTER_MS,
} = {}) {
  let run = null;
  let askedForAccess = false;
  const views = new Set();

  const say = (socket, said) => { if (socket.readyState === OPEN) socket.send(JSON.stringify(said)); };
  const address = current => `${current.origin.replace(/^http/i, "ws")}${SCREEN_PATH}${current.grantId}/relay`;
  const ready = () => engine.ready().catch(() => NOT_READY);
  const askForAccess = need => {
    if (askedForAccess || !ASKABLE.has(need)) return;
    askedForAccess = true;
    void engine.requestAccess().catch(() => {});
  };

  const later = current => {
    if (run !== current || current.timer || current.socket || current.dialing) return;
    const wait = retryMs[Math.min(current.failures, retryMs.length - 1)];
    current.failures += 1;
    current.timer = clock.setTimeout(() => { current.timer = null; void standBy(current); }, wait);
  };

  const view = (current, socket) => {
    const stream = engine.connect();
    let ended = false;
    const entry = {
      write: data => { if (!ended && current.live()) stream.write(Buffer.from(data)); else entry.end(); },
      end: () => {
        if (ended) return;
        ended = true;
        views.delete(entry);
        stream.destroy();
        if (socket.readyState === OPEN) socket.close(1000, "done");
      },
    };
    views.add(entry);
    stream.once("connect", () => say(socket, { t: "opened" }));
    stream.on("data", chunk => {
      if (socket.readyState !== OPEN) { entry.end(); return; }
      socket.send(chunk);
    });
    stream.once("close", () => {
      if (ended) return;
      void ready().then(state => {
        if (!state.screen) say(socket, { t: "refused", ...state });
        entry.end();
      });
    });
    return entry;
  };

  const standBy = async current => {
    if (run !== current || current.socket || current.dialing) return;
    if (!current.live()) { later(current); return; }
    current.dialing = true;
    let extra = {};
    try { extra = (await headers(current.origin)) ?? {}; } catch {}
    const state = await ready();
    current.dialing = false;
    if (run !== current || current.socket) return;
    let socket;
    try {
      socket = new Socket(address(current), {
        headers: { ...extra, origin: current.origin, "x-laterdog-lending": "1", "x-laterdog-computer-secret": current.secret },
      });
    } catch { later(current); return; }
    socket.binaryType = "arraybuffer";
    current.socket = socket;
    let link = null;
    let opening = false;
    socket.addEventListener("open", () => { current.failures = 0; say(socket, { t: "hello", engine: ENGINE_VERSION, ...state }); });
    socket.addEventListener("message", event => {
      if (typeof event.data !== "string") { link?.write(event.data); return; }
      let said = null;
      try { said = JSON.parse(event.data); } catch {}
      if (said?.t === "probe") void ready().then(found => say(socket, { t: "state", ...found }));
      else if (said?.t === "open" && !link && !opening) {
        opening = true;
        if (current.socket === socket) current.socket = null;
        if (!current.live()) { say(socket, { t: "refused", screen: true, need: null }); socket.close(1000, "not lent"); return; }
        current.failures = 0;
        void standBy(current);
        void ready().then(found => {
          if (socket.readyState !== OPEN) return;
          if (!found.screen) { say(socket, { t: "refused", ...found }); socket.close(1000, "screen not ready"); askForAccess(found.need); return; }
          link = view(current, socket);
        });
      }
    });
    socket.addEventListener("close", () => {
      link?.end();
      if (current.socket === socket) { current.socket = null; later(current); }
    });
    socket.addEventListener("error", () => {});
  };

  const redialAfterSleep = current => {
    const socket = current.socket;
    current.socket = null;
    if (current.timer) { clock.clearTimeout(current.timer); current.timer = null; }
    current.failures = 0;
    for (const entry of views) entry.end();
    try { socket?.close(1000, "this Mac woke up"); } catch {}
    void standBy(current);
  };

  const watchSleep = current => {
    let last = now();
    current.wake = clock.setInterval(() => {
      const at = now();
      const slept = at - last > sleptAfterMs;
      last = at;
      if (slept && run === current && !current.dialing) redialAfterSleep(current);
    }, wakeCheckMs);
    current.wake?.unref?.();
  };

  const stop = () => {
    const current = run;
    run = null;
    if (!current) return;
    clock.clearInterval(current.wake);
    if (current.timer) clock.clearTimeout(current.timer);
    if (current.socket?.readyState === OPEN) current.socket.close(1000, "lending stopped");
    else current.socket?.close?.();
    for (const entry of views) entry.end();
  };

  return {
    start({ origin, grantId, secret, live }) {
      if (run && run.origin === origin && run.grantId === grantId && run.secret === secret) { run.live = live; return; }
      stop();
      run = { origin, grantId, secret, live, socket: null, timer: null, wake: null, failures: 0, dialing: false };
      watchSleep(run);
      void standBy(run);
    },
    stop,
    connected: () => run?.socket?.readyState === OPEN,
    viewing: () => views.size,
  };
}
