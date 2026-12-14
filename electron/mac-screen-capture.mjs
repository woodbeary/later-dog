import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
export const CAPTURE_PARTITION = "laterdog-mac-screen";
export const CAPTURE_FPS = 30;
const START_MS = 15_000;

export function primaryScreen(screen) {
  const display = screen.getPrimaryDisplay();
  return { id: String(display.id), width: display.size.width, height: display.size.height };
}

export function createWindowCapture({ BrowserWindow, session, desktopCapturer, screen }, { fps = CAPTURE_FPS } = {}) {
  return {
    size: () => primaryScreen(screen),
    async open({ id, width, height }) {
      const captureSession = session.fromPartition(CAPTURE_PARTITION);
      captureSession.setDisplayMediaRequestHandler((_request, callback) => {
        desktopCapturer.getSources({ types: ["screen"], thumbnailSize: { width: 0, height: 0 } }).then(sources => {
          const source = sources.find(item => item.display_id === id) ?? null;
          callback(source ? { video: source } : {});
        }, () => callback({}));
      }, { useSystemPicker: false });
      const window = new BrowserWindow({
        show: false,
        width: 64,
        height: 64,
        skipTaskbar: true,
        webPreferences: {
          session: captureSession,
          preload: path.join(here, "mac-screen-capture-preload.cjs"),
          backgroundThrottling: false,
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: false,
        },
      });
      const ipc = window.webContents.ipc;
      const asked = new Map();
      let next = 0;
      let failure = null;
      let onFailure = () => {};
      const fail = reason => {
        if (failure) return;
        failure = new Error(reason);
        for (const entry of asked.values()) entry.reject(failure);
        asked.clear();
        onFailure(failure);
      };
      ipc.on("laterdog-mac-screen:tiles", (_event, update) => {
        const entry = asked.get(update.id);
        if (!entry) return;
        asked.delete(update.id);
        entry.resolve({
          width: update.width,
          height: update.height,
          rects: update.rects.map(rect => ({ x: rect.x, y: rect.y, w: rect.w, h: rect.h, jpeg: Buffer.from(rect.jpeg) })),
        });
      });
      ipc.on("laterdog-mac-screen:failed", (_event, { reason }) => fail(reason));
      window.webContents.once("render-process-gone", (_event, details) => fail(`The screen picture's page stopped (${details?.reason ?? "gone"})`));
      const started = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("This Mac's screen did not start")), START_MS);
        ipc.once("laterdog-mac-screen:ready", () => { clearTimeout(timer); resolve(); });
        onFailure = error => { clearTimeout(timer); reject(error); };
      });
      const close = () => {
        if (window.isDestroyed()) return;
        window.webContents.send("laterdog-mac-screen:stop");
        window.destroy();
      };
      try {
        await window.loadFile(path.join(here, "mac-screen-capture.html"));
        window.webContents.send("laterdog-mac-screen:start", { width, height, fps });
        await started;
      } catch (error) {
        close();
        throw error;
      }
      return {
        width,
        height,
        collect({ full, quality }) {
          if (failure) return Promise.reject(failure);
          if (window.isDestroyed()) return Promise.reject(new Error("This Mac's screen stopped"));
          next += 1;
          const id = next;
          return new Promise((resolve, reject) => {
            asked.set(id, { resolve, reject });
            window.webContents.send("laterdog-mac-screen:collect", { id, full, quality });
          });
        },
        refresh() { if (!window.isDestroyed()) window.webContents.send("laterdog-mac-screen:refresh"); },
        onFailure(listener) { onFailure = listener; if (failure) listener(failure); },
        close,
      };
    },
  };
}
