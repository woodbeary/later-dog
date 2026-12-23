import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import WebSocket, { WebSocketServer, type RawData } from "ws";
import type { json as sendJson } from "../harness/http.ts";
import { isSameOrigin, requestOrigin, type RequestAuth } from "../request-auth.ts";
import type { PendingUpgrade, UpgradeOwner } from "../routes/upgrades.ts";
import { SHOW_BROWSER, SHOW_BROWSER_MS } from "./box-browser.ts";
import { boxGuestId } from "./box-machine.ts";
import { boxServiceHere, closeBoxScreen, openedBroken, openScreensIn, ROOM_TRIES, saysBoxFull, type BoxRoom, type BoxService, type OpenScreen } from "./box-room.ts";
import type { ScreenMoment } from "./tab-keeper.ts";

export const BOX_SCREENS_PATH = "/api/box-screens";
const LINK = new RegExp(`^${BOX_SCREENS_PATH}/desktop/([\\w-]{1,64})/(\\d{1,12})\\.([A-Za-z0-9_-]{43})/(websockify|status)$`);
export const BOX_LINK_SECONDS = 30 * 60;
export const SCREEN_CLOSED = "screen_closed";
export const BOX_OPENING = "box_opening";
export const BOX_FULL = "box_full";
const MAX_LINKS = 64;
const RECHECK_MS = 5_000;
const PING_MS = 30_000;
const CALL_MS = 15_000;
const SHOT_MS = 30_000;
const SEEN_MS = 3_000;
const FAILURE_MS = 30_000;
const OPEN_CALL_MS = 180_000;
const MAX_MESSAGE = 16 * 1024 * 1024;
const SHOW_BROWSER_CALL = JSON.stringify({ command: SHOW_BROWSER, timeoutMs: SHOW_BROWSER_MS });
const PICTURE_TRIES = 3;
const RFB_KEY = 4;
const RFB_POINTER = 5;
const { OPEN, CONNECTING } = WebSocket;

export interface BoxScreenTiming {
  waitMs: number;
  openMs: number;
  retryMs: number;
  touchMs: number;
  settleMs: number;
  tidyMs: number;
}

const TIMING: BoxScreenTiming = { waitMs: 45_000, openMs: 120_000, retryMs: 2_000, touchMs: 4 * 60_000, settleMs: 1_000, tidyMs: 5_000 };

export const screenClosedWords = (name: string): string => `${name}'s screen is closed right now.`;
export const screenOpeningWords = (name: string): string => `${name}'s screen is still opening. It takes a few seconds.`;
export const BOX_FULL_WORDS = "All the cloud computer's screens are in use right now. Try again in a few minutes.";
const NOT_SET_UP = "later.dog's own cloud computers are not set up on this installation.";
const BOX_SILENT = "The personal box did not answer. Try again in a moment.";
const LINK_ENDED = "This screen link ended. Open the screen again from later.dog.";

export interface BoxDogScreensDeps {
  cloudHome: boolean;
  onBox(dog: string): boolean;
  live(sessionId: string): boolean;
  service?: () => BoxService | null;
  now?: () => number;
  send?: typeof fetch;
  dial?: (url: string, headers: Record<string, string>) => WebSocket;
  timing?: Partial<BoxScreenTiming>;
  room?: BoxRoom;
  tidy?(dog: string, moment: ScreenMoment): Promise<unknown>;
  pressed?(dog: string): void;
}

export interface BoxDogStatus {
  configured: true;
  place: "box";
  box: { boxId: string; state: "running" | "starting" | "stopped"; desktopAvailable: boolean };
}

export interface BoxDogAnswer { status: number; body: Record<string, unknown> }

export type BoxDogOp = "join" | "screenshot" | "provision";

interface BoxLink { dog: string; name: string; sessionId: string; expires: number }
interface Viewing { dog: string; used: boolean }

export function boxScreenLinkPath(dog: string, expires: number, token: string): string {
  return `${BOX_SCREENS_PATH}/desktop/${dog}/${Math.floor(expires / 1000)}.${token}/`;
}

class BoxScreenError extends Error {
  readonly status: number;
  readonly code: string | undefined;

  constructor(message: string, status: number, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const asBuffer = (data: RawData): Buffer => Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);

const header = (req: IncomingMessage, name: string) => {
  const value = req.headers[name];
  return typeof value === "string" ? value : "";
};

function closeQuietly(socket: WebSocket, code: number, reason: string): void {
  try {
    if (socket.readyState === OPEN) socket.close(code, reason);
    else if (socket.readyState === CONNECTING) socket.terminate();
  } catch {}
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const pressed = (message: Buffer): boolean => message[0] === RFB_KEY || (message[0] === RFB_POINTER && message[1] !== 0);

function refusalCode(answer: unknown): unknown {
  const error = answer && typeof answer === "object" ? (answer as { error?: unknown }).error : undefined;
  return error && typeof error === "object" ? (error as { code?: unknown }).code : undefined;
}

function refusalWords(answer: unknown): string {
  const error = answer && typeof answer === "object" ? (answer as { error?: unknown }).error : undefined;
  const message = error && typeof error === "object" ? (error as { message?: unknown }).message : undefined;
  return typeof message === "string" && message ? message : BOX_SILENT;
}

export function createBoxDogScreens(deps: BoxDogScreensDeps) {
  const now = deps.now ?? Date.now;
  const send = deps.send ?? fetch;
  const dial = deps.dial ?? ((url, headers) => new WebSocket(url, { headers, perMessageDeflate: false, maxPayload: MAX_MESSAGE, handshakeTimeout: CALL_MS }));
  const pending = new Map<IncomingMessage, PendingUpgrade>();
  const sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE, perMessageDeflate: false });
  const links = new Map<string, BoxLink>();
  const sessions = new Map<() => void, Viewing>();
  const presses = new Map<string, number>();
  const opening = new Map<string, Promise<void>>();
  const showing = new Map<string, { again: boolean; done: Promise<void> }>();
  const tidying = new Map<string, Promise<void>>();
  const failures = new Map<string, { at: number; words: string }>();
  const timing: BoxScreenTiming = { ...TIMING, ...deps.timing };
  let stopped = false;

  const service = (): BoxService => {
    let found: BoxService | null = null;
    try { found = (deps.service ?? boxServiceHere)(); } catch {}
    if (!found) throw new BoxScreenError(NOT_SET_UP, 503);
    return found;
  };

  let seen: { at: number; screens: Promise<OpenScreen[]> } | null = null;
  const openDesktops = async (): Promise<OpenScreen[]> => {
    const box = service();
    let response: Response;
    try {
      response = await send(`${box.api}/box`, { headers: { authorization: `Bearer ${box.key}`, accept: "application/json" }, signal: AbortSignal.timeout(CALL_MS) });
    } catch {
      throw new BoxScreenError(BOX_SILENT, 502);
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new BoxScreenError(BOX_SILENT, 502);
    }
    return openScreensIn(await response.json().catch(() => null));
  };
  const desktopOpen = async (dog: string, fresh = false): Promise<boolean> => {
    const at = now();
    let current = seen;
    if (fresh || !current || at - current.at >= SEEN_MS) {
      const screens = openDesktops();
      current = { at, screens };
      seen = current;
      screens.catch(() => { if (seen?.screens === screens) seen = null; });
    }
    return (await current.screens).some((screen) => screen.dog === dog);
  };

  const askToOpen = (dog: string, timeoutMs: number): Promise<Response> => {
    const box = service();
    return send(`${box.api}/box/desktops/${encodeURIComponent(dog)}`, { method: "POST", headers: { authorization: `Bearer ${box.key}`, accept: "application/json" }, signal: AbortSignal.timeout(timeoutMs) });
  };

  const askForBrowser = async (dog: string): Promise<void> => {
    try {
      const box = service();
      const response = await send(`${box.api}/box/desktops/${encodeURIComponent(dog)}/run`, { method: "POST", headers: { authorization: `Bearer ${box.key}`, accept: "application/json", "content-type": "application/json" }, body: SHOW_BROWSER_CALL, signal: AbortSignal.timeout(SHOW_BROWSER_MS + CALL_MS) });
      await response.body?.cancel();
    } catch {}
  };

  const showBrowser = (dog: string): void => {
    const current = showing.get(dog);
    if (current) {
      current.again = true;
      return;
    }
    const turn = { again: true, done: Promise.resolve() };
    const look = async (): Promise<void> => {
      while (turn.again && !stopped && !opening.has(dog)) {
        turn.again = false;
        await askForBrowser(dog);
      }
    };
    turn.done = look().finally(() => { showing.delete(dog); });
    showing.set(dog, turn);
  };

  const tidy = async (dog: string, moment: ScreenMoment): Promise<void> => {
    if (!stopped) await deps.tidy?.(dog, moment).catch(() => undefined);
  };

  const showTo = (dog: string, moment: ScreenMoment): void => {
    showBrowser(dog);
    const shown = showing.get(dog)?.done ?? Promise.resolve();
    const tidied = shown.then(() => tidy(dog, moment)).finally(() => { if (tidying.get(dog) === tidied) tidying.delete(dog); });
    tidying.set(dog, tidied);
  };

  const closeBroken = async (dog: string): Promise<void> => {
    await showing.get(dog)?.done;
    await closeBoxScreen(service(), dog, send);
  };

  const openDesktop = async (dog: string, broken: boolean): Promise<void> => {
    const until = now() + timing.openMs;
    let roomTries = ROOM_TRIES;
    let replaced = broken;
    if (broken) await closeBroken(dog);
    for (;;) {
      let response: Response;
      try {
        response = await askToOpen(dog, OPEN_CALL_MS);
      } catch (error) {
        throw error instanceof BoxScreenError ? error : new BoxScreenError(BOX_SILENT, 502);
      }
      const answer: unknown = await response.json().catch(() => null);
      if (response.ok) {
        if (replaced || !openedBroken(answer)) return;
        replaced = true;
        await closeBroken(dog);
        continue;
      }
      if (saysBoxFull(response.status, answer)) {
        if (roomTries-- > 0 && await deps.room?.make()) continue;
        throw new BoxScreenError(BOX_FULL_WORDS, 503, BOX_FULL);
      }
      if (response.status !== 503 || now() >= until) throw new BoxScreenError(refusalWords(answer), 502);
      await wait(timing.retryMs);
    }
  };

  const openOnce = (dog: string, broken = false): Promise<void> => {
    const already = opening.get(dog);
    if (already) return already;
    const running = openDesktop(dog, broken).finally(() => { opening.delete(dog); seen = null; });
    running.then(() => {
      failures.delete(dog);
      showTo(dog, "opened");
    }, (error: unknown) => {
      failures.set(dog, { at: now(), words: error instanceof BoxScreenError ? error.message : BOX_SILENT });
    });
    opening.set(dog, running);
    return running;
  };

  const ensureOpen = async (dog: string, name: string): Promise<void> => {
    if (!opening.has(dog) && await desktopOpen(dog, true)) {
      showTo(dog, "joined");
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new BoxScreenError(screenOpeningWords(name), 503, BOX_OPENING)), timing.waitMs);
    });
    try {
      await Promise.race([openOnce(dog), late]);
    } finally {
      clearTimeout(timer);
    }
  };

  const replaceBroken = async (dog: string, name: string): Promise<void> => {
    const screen = (await openDesktops()).find((candidate) => candidate.dog === dog);
    if (screen?.lostParts) void openOnce(dog, true);
    else if (screen) await wait(timing.retryMs);
    await ensureOpen(dog, name);
  };

  const keepOpen = async (dog: string): Promise<void> => {
    try {
      const response = await askToOpen(dog, CALL_MS);
      await response.body?.cancel();
    } catch {}
  };

  const status = async (dog: string): Promise<BoxDogStatus> => {
    const boxId = boxGuestId(dog);
    if (opening.has(dog)) return { configured: true, place: "box", box: { boxId, state: "starting", desktopAvailable: false } };
    const open = await desktopOpen(dog);
    return { configured: true, place: "box", box: { boxId, state: open ? "running" : "stopped", desktopAvailable: open } };
  };

  const issue = (dog: string, name: string, sessionId: string): { token: string; expires: number } => {
    const at = now();
    for (const [token, link] of links) if (link.expires <= at) links.delete(token);
    while (links.size >= MAX_LINKS) links.delete(links.keys().next().value!);
    const token = randomBytes(32).toString("base64url");
    const expires = at + BOX_LINK_SECONDS * 1000;
    links.set(token, { dog, name, sessionId, expires });
    return { token, expires };
  };

  const linkFor = (dog: string, expires: string, token: string): BoxLink | null => {
    const link = links.get(token);
    if (!link || link.dog !== dog || Math.floor(link.expires / 1000) !== Number(expires)) return null;
    if (link.expires <= now() || !deps.live(link.sessionId)) { links.delete(token); return null; }
    return link;
  };

  const screenshot = async (dog: string, name: string): Promise<{ png: string; format: "png" }> => {
    const box = service();
    if (tidying.has(dog)) await Promise.race([tidying.get(dog), wait(timing.tidyMs)]);
    let response: Response;
    try {
      response = await send(`${box.api}/box/desktops/${encodeURIComponent(dog)}/screenshot`, { headers: { authorization: `Bearer ${box.key}` }, signal: AbortSignal.timeout(SHOT_MS) });
    } catch {
      throw new BoxScreenError(BOX_SILENT, 502);
    }
    if (!response.ok) {
      const refused: unknown = await response.json().catch(() => null);
      if (response.status === 404 || (response.status === 503 && refusalCode(refused) === "box_starting")) throw new BoxScreenError(screenClosedWords(name), 409, SCREEN_CLOSED);
      const why = refusalWords(refused);
      throw new BoxScreenError(why === BOX_SILENT ? why : `The picture of ${name}'s screen could not be taken. ${why}`, 502);
    }
    return { png: Buffer.from(await response.arrayBuffer()).toString("base64"), format: "png" };
  };

  const answer = async (op: BoxDogOp, ask: { dog: string; name: string; auth: RequestAuth; req: IncomingMessage }): Promise<BoxDogAnswer> => {
    try {
      if (op === "screenshot") return { status: 200, body: await screenshot(ask.dog, ask.name) };
      if (op === "provision") {
        await ensureOpen(ask.dog, ask.name);
        return { status: 200, body: { ready: true, place: "box" } };
      }
      const sessionId = ask.auth.kind === "session" && deps.live(ask.auth.session.id) ? ask.auth.session.id : null;
      if (!sessionId || !isSameOrigin(ask.req)) return { status: 403, body: { error: "Open this screen from the later.dog app." } };
      await ensureOpen(ask.dog, ask.name);
      const { token, expires } = issue(ask.dog, ask.name, sessionId);
      const relative = boxScreenLinkPath(ask.dog, expires, token);
      const origin = requestOrigin(ask.req);
      return { status: 200, body: { joinUrl: origin ? `${origin}${relative}` : relative, state: "running", place: "box" } };
    } catch (error) {
      if (error instanceof BoxScreenError) return { status: error.status, body: { error: error.message, ...(error.code ? { code: error.code } : {}) } };
      throw error;
    }
  };

  const proxy = (viewer: WebSocket, link: BoxLink) => {
    const held: Array<{ data: Buffer; binary: boolean }> = [];
    let box: WebSocket | null = null;
    let ended = false;
    const viewing: Viewing = { dog: link.dog, used: false };
    const end = (code: number, reason: string) => {
      if (ended) return;
      ended = true;
      clearInterval(recheck);
      sessions.delete(stop);
      closeQuietly(viewer, code, reason);
      if (box) closeQuietly(box, 1000, "done");
      if (viewing.used) void tidy(link.dog, "left");
    };
    const stop = () => end(1001, "later.dog is restarting");
    sessions.set(stop, viewing);
    let settled: ReturnType<typeof setTimeout> | undefined;
    let touchedAt = now();
    let ticks = 0;
    const recheck = setInterval(() => {
      if (!deps.live(link.sessionId)) { end(4003, "Viewer access ended"); return; }
      if (now() - touchedAt >= timing.touchMs && box?.readyState === OPEN) {
        touchedAt = now();
        void keepOpen(link.dog);
      }
      if (++ticks % Math.round(PING_MS / RECHECK_MS) !== 0) return;
      if (viewer.readyState === OPEN) viewer.ping();
      if (box?.readyState === OPEN) box.ping();
    }, Math.min(RECHECK_MS, timing.touchMs));
    recheck.unref();
    const connect = (tries: number) => {
      let socket: WebSocket;
      try {
        const reach = service();
        socket = dial(`${reach.api.replace(/^http/i, "ws")}/box/desktops/${encodeURIComponent(link.dog)}/viewer`, { authorization: `Bearer ${reach.key}` });
      } catch {
        end(1011, "The personal box is not set up");
        return;
      }
      box = socket;
      let shown = false;
      const tryAgain = () => {
        if (tries === PICTURE_TRIES) { end(1011, "The personal box did not answer"); return; }
        box = null;
        const ready = tries === 1 ? ensureOpen(link.dog, link.name) : replaceBroken(link.dog, link.name);
        void ready.then(() => { if (!ended) connect(tries + 1); }, () => end(1011, "The screen did not open"));
      };
      socket.on("open", () => {
        touchedAt = now();
        for (const message of held.splice(0)) socket.send(message.data, { binary: message.binary });
      });
      socket.on("message", (data, binary) => {
        shown = true;
        if (viewer.readyState === OPEN) viewer.send(asBuffer(data), { binary });
      });
      socket.on("error", () => {
        if (ended || box !== socket) return;
        if (shown) end(1011, "The personal box did not answer");
        else tryAgain();
      });
      socket.on("close", () => {
        if (ended || box !== socket) return;
        if (shown) end(1000, "The screen closed");
        else tryAgain();
      });
    };
    viewer.on("message", (data, binary) => {
      const bytes = asBuffer(data);
      if (pressed(bytes)) {
        viewing.used = true;
        presses.set(link.dog, (presses.get(link.dog) ?? 0) + 1);
        deps.pressed?.(link.dog);
        clearTimeout(settled);
        settled = setTimeout(() => showBrowser(link.dog), timing.settleMs);
        settled.unref();
      }
      if (box?.readyState === OPEN) box.send(bytes, { binary });
      else if (!ended) held.push({ data: bytes, binary });
    });
    viewer.on("error", () => end(1011, "viewer error"));
    viewer.on("close", () => end(1000, "done"));
    connect(1);
  };

  const linkState = async (dog: string): Promise<{ state: string; problem?: string }> => {
    if (opening.has(dog)) return { state: "starting" };
    if (await desktopOpen(dog, true)) return { state: "running" };
    const failed = failures.get(dog);
    return failed && now() - failed.at < FAILURE_MS ? { state: "error", problem: failed.words } : { state: "sleeping" };
  };

  const serveLink = async (req: IncomingMessage, res: ServerResponse, method: string, path: string, json: typeof sendJson): Promise<boolean> => {
    const match = deps.cloudHome ? LINK.exec(path) : null;
    if (!match) return false;
    res.setHeader("cache-control", "private, no-store");
    res.setHeader("referrer-policy", "no-referrer");
    if (method !== "GET") { json(res, 405, { error: "method not allowed" }); return true; }
    const link = linkFor(match[1]!, match[2]!, match[3]!);
    if (!link) { json(res, 404, { error: LINK_ENDED }); return true; }
    if (match[4] === "status") {
      try {
        json(res, 200, await linkState(link.dog));
      } catch (error) {
        json(res, error instanceof BoxScreenError ? error.status : 502, { error: error instanceof Error ? error.message : BOX_SILENT });
      }
      return true;
    }
    const upgrade = pending.get(req);
    if (!upgrade) { json(res, 426, { error: "WebSocket upgrade required" }); return true; }
    if (!isSameOrigin(req)) { json(res, 403, { error: "forbidden" }); return true; }
    if (header(req, "upgrade").toLowerCase() !== "websocket" || !header(req, "sec-websocket-key")) {
      json(res, 400, { error: "Invalid WebSocket handshake" });
      return true;
    }
    if (stopped || upgrade.socket.destroyed) return true;
    upgrade.release();
    pending.delete(req);
    res.detachSocket(upgrade.socket);
    const head = upgrade.head;
    upgrade.head = Buffer.alloc(0);
    sockets.handleUpgrade(req, upgrade.socket, head, (ws) => proxy(ws, link));
    return true;
  };

  const upgrades: UpgradeOwner = {
    owns: (path) => deps.cloudHome && LINK.test(path),
    stopped: () => stopped,
    pending,
  };

  return {
    onBox: (dog: string) => deps.cloudHome && deps.onBox(dog),
    openNow: async (): Promise<string[]> => (await openDesktops()).map((screen) => screen.dog).filter(deps.onBox),
    watching: (dog: string) => [...sessions.values()].some((viewing) => viewing.dog === dog),
    using: (dog: string) => [...sessions.values()].some((viewing) => viewing.dog === dog && viewing.used),
    presses: (dog: string) => presses.get(dog) ?? 0,
    isOpen: (dog: string) => desktopOpen(dog, true),
    status,
    answer,
    serveLink,
    upgrades,
    close() {
      stopped = true;
      for (const stop of sessions.keys()) stop();
      for (const upgrade of pending.values()) upgrade.close();
      sockets.close();
    },
  };
}
