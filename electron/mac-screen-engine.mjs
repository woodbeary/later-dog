import { spawn as spawnProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { createMacKeys, createMacPointer } from "./mac-screen-keys.mjs";
import { createMacInput } from "./mac-screen-input.mjs";
import { createRfbServer } from "./mac-screen-rfb.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
export const ENGINE_VERSION = 1;
export const WATCH_MS = 1000;
export const ASK_AFTER_MS = 10_000;
export const GONE_AFTER_MS = 30_000;
const AWAKE_SECONDS = 24 * 60 * 60;
export const SCREEN_NEED = Object.freeze({ screen: "screen", control: "control", both: "screen-and-control", locked: "locked" });

export function needOf(access) {
  if (access.locked) return SCREEN_NEED.locked;
  if (!access.screen && !access.control) return SCREEN_NEED.both;
  if (!access.screen) return SCREEN_NEED.screen;
  if (!access.control) return SCREEN_NEED.control;
  return null;
}

export function keepDisplayAwake({ spawn = spawnProcess, pid = process.pid } = {}) {
  const child = spawn("/usr/bin/caffeinate", ["-d", "-u", "-t", String(AWAKE_SECONDS), "-w", String(pid)], { stdio: "ignore" });
  child.on("error", () => {});
  return () => { if (child.exitCode === null && child.signalCode === null) child.kill(); };
}

export const APP_NAME = "later.dog";
export const SCREEN_NAME = `${APP_NAME} layout-keys`;

function screenAccess(makeInput, app) {
  return async () => {
    const input = makeInput();
    try {
      const access = await input.status();
      const need = needOf(access);
      return { screen: need === null, need, app };
    } finally {
      input.close();
    }
  };
}

function accessRequest(makeInput) {
  return async () => {
    const input = makeInput();
    try {
      await input.requestAccess();
    } finally {
      input.close();
    }
  };
}

export function createMacScreenEngine({
  capture, input: makeInput = () => createMacInput(), awake = keepDisplayAwake, name = SCREEN_NAME, app = APP_NAME, clock = globalThis, watchMs = WATCH_MS,
  now = () => Date.now(), askAfterMs = ASK_AFTER_MS, goneAfterMs = GONE_AFTER_MS,
}) {
  return {
    ready: screenAccess(makeInput, app),
    requestAccess: accessRequest(makeInput),
    connect() {
      const endpoint = new EventEmitter();
      const input = makeInput();
      const keys = createMacKeys();
      const pointer = createMacPointer();
      const size = capture.size();
      let rfb = null;
      let picture = null;
      let ended = false;
      let stopAwake = () => {};
      let clipboardCount = null;
      let watching = false;
      let heardAt = now();
      const opening = capture.open(size);
      const act = action => input.act(action);
      const did = actions => {
        for (const action of actions) act(action);
        if (actions.length) endpoint.emit("input");
      };
      const stillThere = () => {
        const quiet = now() - heardAt;
        if (quiet < askAfterMs || rfb?.cannotBeAsked()) return true;
        if (quiet >= goneAfterMs) return false;
        rfb?.ask();
        return true;
      };
      const finish = reason => {
        if (ended) return;
        ended = true;
        clock.clearInterval(watcher);
        for (const action of pointer.releaseAll()) act(action);
        for (const key of keys.releaseAll()) act({ kind: "key", ...key });
        input.close();
        stopAwake();
        void opening.then(opened => opened.close(), () => {});
        rfb?.end(reason);
        endpoint.emit("close", reason);
      };
      const watch = async () => {
        if (ended || watching) return;
        watching = true;
        try {
          const access = await input.status();
          if (access.locked) { finish("This Mac locked"); return; }
          const count = await input.clipboardCount();
          if (clipboardCount === null) clipboardCount = count;
          else if (count !== clipboardCount) {
            clipboardCount = count;
            const text = await input.readClipboard();
            if (!ended && text) rfb?.clipboardChanged(text);
          }
        } catch (error) {
          finish(error?.message ?? "This Mac's input stopped");
        } finally {
          watching = false;
        }
      };
      const watcher = clock.setInterval(() => {
        if (stillThere()) void watch();
        else finish("The viewer stopped answering");
      }, watchMs);
      opening.then(opened => {
        if (ended) { opened.close(); return; }
        picture = opened;
        opened.onFailure(error => finish(error.message));
      }, error => finish(error?.message ?? "This Mac's screen did not start"));
      endpoint.write = chunk => {
        if (ended) return;
        heardAt = now();
        rfb?.receive(chunk);
      };
      endpoint.destroy = () => finish("done");
      process.nextTick(() => {
        if (ended) return;
        endpoint.emit("connect");
        stopAwake = awake();
        rfb = createRfbServer({
          width: size.width,
          height: size.height,
          name,
          send: chunk => { if (!ended) endpoint.emit("data", chunk); },
          close: reason => finish(reason),
          screen: {
            collect: options => opening.then(opened => opened.collect(options)),
            refresh: () => picture?.refresh(),
          },
          pointer: (x, y, mask) => did(pointer.move(x, y, mask, keys.flags())),
          key: (keysym, down) => did(keys.press(keysym, down).map(key => ({ kind: "key", ...key }))),
          clipboard: {
            set: text => {
              endpoint.emit("input");
              return input.writeClipboard(text).then(count => { clipboardCount = count; }, () => {});
            },
            get: () => input.readClipboard(),
          },
        });
      });
      return endpoint;
    },
  };
}

export const HELPER_PATH = path.join(here, "mac-screen-helper.mjs");
const HELPER_LEAVE_MS = 3000;
export const HELPER_SAYS = "later.dog Mac screen: ";

export function electronBinary(require = createRequire(import.meta.url)) {
  return require("electron");
}

export function createHelperEngine({
  spawn = spawnProcess, electron = electronBinary, helper = HELPER_PATH, input: makeInput = () => createMacInput({ spawn }), log = () => {}, app = APP_NAME,
} = {}) {
  return {
    ready: screenAccess(makeInput, app),
    requestAccess: accessRequest(makeInput),
    connect() {
      const endpoint = new EventEmitter();
      const env = { ...process.env };
      delete env.ELECTRON_RUN_AS_NODE;
      const child = spawn(electron(), [helper], { stdio: ["pipe", "pipe", "pipe"], env });
      let ended = false;
      let said = "";
      readline.createInterface({ input: child.stderr }).on("line", line => {
        if (!line.startsWith(HELPER_SAYS)) return;
        said = line.slice(HELPER_SAYS.length).trim();
        log(`Mac screen: ${said}`);
      });
      let leaving = null;
      const finish = reason => {
        if (ended) return;
        ended = true;
        clearTimeout(leaving);
        if (child.exitCode === null && child.signalCode === null) child.kill();
        endpoint.emit("close", reason);
      };
      child.once("spawn", () => { if (!ended) endpoint.emit("connect"); });
      child.once("error", error => finish(error.message));
      child.once("exit", () => setImmediate(() => finish(said || "This Mac's screen stopped")));
      child.stdout.on("data", chunk => { if (!ended) endpoint.emit("data", chunk); });
      child.stdin.on("error", () => {});
      endpoint.write = chunk => { if (!ended && !leaving) child.stdin.write(chunk); };
      endpoint.destroy = () => {
        if (ended || leaving) return;
        child.stdin.end();
        leaving = setTimeout(() => finish("done"), HELPER_LEAVE_MS);
        leaving.unref?.();
      };
      return endpoint;
    },
  };
}
