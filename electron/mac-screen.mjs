import net from "node:net";
import os from "node:os";

export const SCREEN_PATH = "/api/computer-screens/";
export const SCREEN_PORT = 5900;
export const SCREEN_RETRY_MS = Object.freeze([1000, 3000, 10_000, 30_000, 60_000]);
const PROBE_MS = 1500;
const OPEN = 1;
const PAUSE_ABOVE = 8 << 20;
const RESUME_BELOW = 1 << 20;
const DRAIN_MS = 30;
export const WAKE_CHECK_MS = 5000;
export const SLEPT_AFTER_MS = 30_000;

const macUser = value => (typeof value === "string" && /^[a-z0-9_][a-z0-9_.-]{0,63}$/i.test(value) ? value : "");

export function screenSharingOn({ port = SCREEN_PORT, dial = options => net.connect(options), waitMs = PROBE_MS, clock = globalThis } = {}) {
  return new Promise(resolve => {
    let done = false;
    let socket = null;
    const finish = on => {
      if (done) return;
      done = true;
      clock.clearTimeout(timer);
      socket?.destroy();
      resolve(on);
    };
    const timer = clock.setTimeout(() => finish(false), waitMs);
    try { socket = dial({ host: "127.0.0.1", port }); } catch { finish(false); return; }
    socket.once("data", chunk => finish(/^RFB \d{3}\.\d{3}\n/.test(Buffer.from(chunk).toString("latin1"))));
    socket.once("error", () => finish(false));
    socket.once("close", () => finish(false));
  });
}

export function createMacScreen({
  headers = async () => ({}), WebSocket: Socket = globalThis.WebSocket, dial = options => net.connect(options),
  port = SCREEN_PORT, clock = globalThis, user = () => os.userInfo().username, retryMs = SCREEN_RETRY_MS,
  probe = () => screenSharingOn({ port, dial, clock }),
  now = () => Date.now(), wakeCheckMs = WAKE_CHECK_MS, sleptAfterMs = SLEPT_AFTER_MS,
} = {}) {
  let run = null;
  const views = new Set();

  const say = (socket, said) => { if (socket.readyState === OPEN) socket.send(JSON.stringify(said)); };
  const address = current => `${current.origin.replace(/^http/i, "ws")}${SCREEN_PATH}${current.grantId}/relay`;

  const later = current => {
    if (run !== current || current.timer || current.socket || current.dialing) return;
    const wait = retryMs[Math.min(current.failures, retryMs.length - 1)];
    current.failures += 1;
    current.timer = clock.setTimeout(() => { current.timer = null; void standBy(current); }, wait);
  };

  const view = (current, socket) => {
    const tcp = dial({ host: "127.0.0.1", port });
    let opened = false;
    let ended = false;
    let draining = null;
    const entry = {
      write: data => { if (!ended && current.live()) tcp.write(Buffer.from(data)); else entry.end(); },
      end: () => {
        if (ended) return;
        ended = true;
        views.delete(entry);
        if (draining) clock.clearInterval(draining);
        tcp.destroy();
        if (socket.readyState === OPEN) socket.close(1000, "done");
      },
    };
    views.add(entry);
    tcp.once("connect", () => { opened = true; say(socket, { t: "opened" }); });
    tcp.on("data", chunk => {
      if (socket.readyState !== OPEN) { entry.end(); return; }
      socket.send(chunk);
      if (draining || socket.bufferedAmount <= PAUSE_ABOVE) return;
      tcp.pause();
      draining = clock.setInterval(() => {
        if (socket.readyState !== OPEN) { entry.end(); return; }
        if (socket.bufferedAmount >= RESUME_BELOW) return;
        clock.clearInterval(draining);
        draining = null;
        tcp.resume();
      }, DRAIN_MS);
    });
    tcp.once("error", () => { if (!opened) say(socket, { t: "refused", screen: false }); entry.end(); });
    tcp.once("close", entry.end);
    return entry;
  };

  const standBy = async current => {
    if (run !== current || current.socket || current.dialing) return;
    if (!current.live()) { later(current); return; }
    current.dialing = true;
    let extra = {};
    try { extra = (await headers(current.origin)) ?? {}; } catch {}
    const screen = await probe().catch(() => false);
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
    socket.addEventListener("open", () => { current.failures = 0; say(socket, { t: "hello", user: macUser(user()), screen }); });
    socket.addEventListener("message", event => {
      if (typeof event.data !== "string") { link?.write(event.data); return; }
      let said = null;
      try { said = JSON.parse(event.data); } catch {}
      if (said?.t === "probe") void probe().catch(() => false).then(on => say(socket, { t: "state", screen: on }));
      else if (said?.t === "open" && !link) {
        if (current.socket === socket) current.socket = null;
        if (!current.live()) { say(socket, { t: "refused", screen: true }); socket.close(1000, "not lent"); return; }
        current.failures = 0;
        link = view(current, socket);
        void standBy(current);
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
