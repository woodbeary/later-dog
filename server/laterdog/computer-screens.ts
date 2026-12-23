import { randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { WebSocketServer, type RawData, type WebSocket } from "ws";
import type { json as sendJson } from "../harness/http.ts";
import { isSameOrigin, requestOrigin, type RequestAuth } from "../request-auth.ts";
import { PASS, type RouteHandler } from "../routes/table.ts";
import type { PendingUpgrade, UpgradeOwner } from "../routes/upgrades.ts";

const MAC_ID = "([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})";
export const SCREENS_PATH = "/api/computer-screens";
const RELAY = new RegExp(`^${SCREENS_PATH}/${MAC_ID}/relay$`, "i");
const JOIN = new RegExp(`^${SCREENS_PATH}/${MAC_ID}/join$`, "i");
const LINK = new RegExp(`^${SCREENS_PATH}/desktop/${MAC_ID}/(\\d{1,12})\\.([A-Za-z0-9_-]{43})/(websockify|status)$`, "i");

export const SCREEN_LINK_SECONDS = 30 * 60;
export type ScreenNeed = "update" | "screen" | "control" | "screen-and-control" | "locked" | "off";
const NEEDS: ReadonlySet<string> = new Set<ScreenNeed>(["update", "screen", "control", "screen-and-control", "locked", "off"]);
const ASKABLE: ReadonlySet<ScreenNeed | null> = new Set<ScreenNeed | null>(["screen", "control", "screen-and-control"]);
export const MAC_ENGINE = 1;
const DEFAULT_APP = "later.dog";

export function screenNeedWords(need: ScreenNeed | null, app = DEFAULT_APP): string {
  if (need === "update") return "Update later.dog on this Mac to see its screen here.";
  if (need === "locked") return "This Mac is locked. Unlock it, then try again.";
  if (need === "off") return "Screen sharing is turned off on this Mac. On the Mac, allow it again from later.dog in the menu bar or in Settings.";
  if (need === "control") return `later.dog needs permission to control this Mac. On the Mac, open System Settings → Privacy & Security → Accessibility and turn on ${app}.`;
  if (need === "screen-and-control") return `later.dog needs permission to see and control this Mac. On the Mac, open System Settings → Privacy & Security and turn on ${app} under Screen & System Audio Recording and under Accessibility.`;
  return `later.dog needs permission to see this Mac's screen. On the Mac, open System Settings → Privacy & Security → Screen & System Audio Recording and turn on ${app}.`;
}
export const MAC_AWAY_WORDS = "This Mac isn't connected to your later.dog Cloud right now. Wake it and keep later.dog open on it.";
const OPEN_MS = 8_000;
const RENEW_MS = 10_000;
const LINE_WAIT_MS = 5_000;
const PROBE_MS = 2_500;
const PING_MS = 25_000;
const RECHECK_MS = 5_000;
const MAX_MESSAGE = 4 << 20;
const MAX_WAITING_BYTES = 1 << 20;
const MAX_LINKS = 64;
const OPEN = 1;
export const SCREEN_CLOSE = Object.freeze({ notAllowed: 1008, replaced: 4000, notReady: 4001, macAway: 4002 });

export interface ScreenMac { id: string; name: string }

export interface ComputerScreensDeps {
  cloudHome: boolean;
  live(sessionId: string): boolean;
  lender(computerId: string, sessionId: string, secret: string): ScreenMac | null;
  known(): ReadonlyArray<{ id: string; name: string; online: boolean }>;
  label?: (sessionId: string) => string | undefined;
  now?: () => number;
  openMs?: number;
  lineWaitMs?: number;
  probeMs?: number;
}

export interface MacScreenState { id: string; name: string; online: boolean; screen: boolean | null; need: ScreenNeed | null; app: string }

interface ScreenFacts { screen: boolean; need: ScreenNeed | null; app: string }
type Said = ({ t: "hello"; engine: boolean } & ScreenFacts) | ({ t: "state" } & ScreenFacts) | { t: "opened" } | ({ t: "refused" } & ScreenFacts);

interface MacLine {
  ws: WebSocket;
  mac: ScreenMac;
  engine: boolean;
  allowed: () => boolean;
  alive: boolean;
  silent: boolean;
  heardTimes: number;
  ping: NodeJS.Timeout;
  heard: (said: Said) => void;
  bytes: (data: Buffer) => void;
}

interface ScreenLink { macId: string; sessionId: string; expires: number }

const header = (req: IncomingMessage, name: string) => {
  const value = req.headers[name];
  return typeof value === "string" ? value : "";
};

const asBuffer = (data: RawData): Buffer => Buffer.isBuffer(data) ? data : Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);

const plainApp = (value: unknown): string => typeof value === "string" && /^[\w][\w .-]{0,39}$/.test(value) ? value : DEFAULT_APP;

function readFacts(said: Record<string, unknown>): ScreenFacts {
  const need = typeof said.need === "string" && NEEDS.has(said.need) ? said.need as ScreenNeed : null;
  return { screen: said.screen === true && need === null, need: said.screen === true ? need : need ?? "screen", app: plainApp(said.app) };
}

export function readSaid(text: string): Said | null {
  let said: unknown;
  try { said = JSON.parse(text); } catch { return null; }
  if (!said || typeof said !== "object") return null;
  const fields = said as Record<string, unknown>;
  const { t } = fields;
  if (t === "hello") return fields.engine === MAC_ENGINE ? { t, engine: true, ...readFacts(fields) } : { t, engine: false, screen: false, need: "update", app: DEFAULT_APP };
  if (t === "state" || t === "refused") return { t, ...readFacts(fields) };
  if (t === "opened") return { t };
  return null;
}

const OUTDATED: ScreenFacts = Object.freeze({ screen: false, need: "update", app: DEFAULT_APP });

export function screenLinkPath(macId: string, expires: number, token: string): string {
  return `${SCREENS_PATH}/desktop/${macId}/${Math.floor(expires / 1000)}.${token}/`;
}

export function createComputerScreens(deps: ComputerScreensDeps) {
  const now = deps.now ?? Date.now;
  const openMs = deps.openMs ?? OPEN_MS;
  const lineWaitMs = deps.lineWaitMs ?? LINE_WAIT_MS;
  const probeMs = deps.probeMs ?? PROBE_MS;
  const pending = new Map<IncomingMessage, PendingUpgrade>();
  const sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE, perMessageDeflate: false });
  const waiting = new Map<string, MacLine>();
  const facts = new Map<string, { screen: boolean | null; need: ScreenNeed | null; app: string }>();
  const links = new Map<string, ScreenLink>();
  const sessions = new Set<() => void>();
  const renewing = new Map<string, number>();
  const lenders = new Map<string, string>();
  const awaiting = new Map<string, Set<() => void>>();
  let stopped = false;

  const send = (ws: WebSocket, said: { t: string; by?: string }) => { if (ws.readyState === OPEN) ws.send(JSON.stringify(said)); };
  const note = (macId: string, change: { screen: boolean | null; need?: ScreenNeed | null; app?: string }) => {
    const before = facts.get(macId) ?? { screen: null, need: null, app: DEFAULT_APP };
    facts.set(macId, { screen: change.screen, need: change.need === undefined ? before.need : change.need, app: change.app ?? before.app });
  };
  const factsOf = (line: MacLine, said: ScreenFacts): ScreenFacts => line.engine ? said : OUTDATED;

  const takeMac = (ws: WebSocket, mac: ScreenMac, allowed: () => boolean) => {
    const line: MacLine = {
      ws, mac, allowed, engine: false, alive: true, silent: false, heardTimes: 0,
      ping: setInterval(() => {
        if (!line.alive || !allowed()) { ws.terminate(); return; }
        line.alive = false;
        ws.ping();
      }, PING_MS),
      heard: (said) => {
        if (said.t === "hello") line.engine = said.engine;
        if (said.t === "hello" || said.t === "state") note(mac.id, factsOf(line, said));
      },
      bytes: () => {},
    };
    line.ping.unref();
    const before = waiting.get(mac.id);
    waiting.set(mac.id, line);
    if (before && before.ws !== ws) before.ws.close(SCREEN_CLOSE.replaced, "replaced");
    const wakers = awaiting.get(mac.id);
    awaiting.delete(mac.id);
    for (const wake of wakers ?? []) wake();
    const spoke = () => { line.alive = true; line.silent = false; line.heardTimes += 1; };
    ws.on("pong", spoke);
    ws.on("message", (data, binary) => {
      spoke();
      if (binary) { line.bytes(asBuffer(data)); return; }
      const said = readSaid(asBuffer(data).toString("utf8"));
      if (said) line.heard(said);
    });
    ws.on("close", () => {
      clearInterval(line.ping);
      if (waiting.get(mac.id) === line) waiting.delete(mac.id);
    });
    ws.on("error", () => ws.terminate());
  };

  const answering = (line: MacLine | undefined) => line?.ws.readyState === OPEN && !line.silent;
  const online = (macId: string) => answering(waiting.get(macId)) || deps.known().some(mac => mac.id === macId && mac.online);
  const renewedLately = (macId: string) => now() - (renewing.get(macId) ?? -Infinity) < RENEW_MS;
  const lineReady = (macId: string) => answering(waiting.get(macId)) || renewedLately(macId);

  const known = (macId: string) => facts.get(macId) ?? { screen: null, need: null, app: DEFAULT_APP };

  const probe = (macId: string): Promise<{ screen: boolean | null; need: ScreenNeed | null; app: string }> => {
    const line = waiting.get(macId);
    if (!line || line.ws.readyState !== OPEN || line.silent) return Promise.resolve(known(macId));
    return new Promise(resolve => {
      const heard = line.heard;
      const heardBefore = line.heardTimes;
      const done = () => { clearTimeout(timer); line.heard = heard; resolve(known(macId)); };
      const timer = setTimeout(() => {
        if (line.heardTimes === heardBefore) line.silent = true;
        done();
      }, probeMs);
      timer.unref();
      line.heard = (said) => {
        heard(said);
        if (said.t === "state") done();
      };
      send(line.ws, { t: "probe" });
    });
  };

  const view = async (macId: string): Promise<MacScreenState | null> => {
    const mac = deps.known().find(entry => entry.id === macId) ?? (waiting.has(macId) ? { ...waiting.get(macId)!.mac, online: true } : null);
    if (!mac) return null;
    const found = waiting.has(macId) ? await probe(macId) : known(macId);
    return { id: mac.id, name: mac.name, online: online(macId), screen: found.screen, need: found.need, app: found.app };
  };

  const issue = (macId: string, sessionId: string): { token: string; expires: number } => {
    const at = now();
    for (const [token, link] of links) if (link.expires <= at) links.delete(token);
    while (links.size >= MAX_LINKS) links.delete(links.keys().next().value!);
    const token = randomBytes(32).toString("base64url");
    const expires = at + SCREEN_LINK_SECONDS * 1000;
    links.set(token, { macId, sessionId, expires });
    return { token, expires };
  };

  const linkFor = (macId: string, expires: string, token: string): ScreenLink | null => {
    const link = links.get(token);
    if (!link || link.macId !== macId || Math.floor(link.expires / 1000) !== Number(expires)) return null;
    if (link.expires <= now() || !deps.live(link.sessionId)) { links.delete(token); return null; }
    return link;
  };

  const awaitLine = (viewer: WebSocket, link: ScreenLink, deadline: number) => {
    const wakers = awaiting.get(link.macId) ?? new Set<() => void>();
    awaiting.set(link.macId, wakers);
    const done = () => {
      clearTimeout(timer);
      wakers.delete(wake);
      if (!wakers.size && awaiting.get(link.macId) === wakers) awaiting.delete(link.macId);
      sessions.delete(stop);
      viewer.off("close", done);
    };
    const wake = () => {
      done();
      if (viewer.readyState === OPEN) pair(viewer, link, deadline);
    };
    const stop = () => {
      done();
      viewer.close(1001, "later.dog is restarting");
    };
    const timer = setTimeout(wake, Math.max(0, deadline - now()));
    timer.unref();
    wakers.add(wake);
    sessions.add(stop);
    viewer.on("close", done);
  };

  const pair = (viewer: WebSocket, link: ScreenLink, until = 0) => {
    const line = waiting.get(link.macId);
    if (!line || line.ws.readyState !== OPEN || line.silent || !line.allowed()) {
      const deadline = until || (renewedLately(link.macId) ? now() + lineWaitMs : 0);
      if (deadline > now() && !stopped && viewer.readyState === OPEN) { awaitLine(viewer, link, deadline); return; }
      if (until && now() - (renewing.get(link.macId) ?? now()) >= lineWaitMs) renewing.delete(link.macId);
      viewer.close(SCREEN_CLOSE.macAway, "This Mac is not connected");
      return;
    }
    waiting.delete(link.macId);
    const pairedAt = now();
    renewing.set(link.macId, pairedAt);
    const mac = line.ws;
    const held: Buffer[] = [];
    let heldBytes = 0;
    let joined = false;
    let ended = false;
    const end = (code: number, reason: string) => {
      if (ended) return;
      ended = true;
      clearTimeout(opening);
      clearInterval(recheck);
      clearInterval(line.ping);
      sessions.delete(stop);
      if (viewer.readyState === OPEN) viewer.close(code, reason); else viewer.terminate();
      if (mac.readyState === OPEN) mac.close(1000, "done"); else mac.terminate();
    };
    const stop = () => end(1001, "later.dog is restarting");
    sessions.add(stop);
    const opening = setTimeout(() => {
      if (waiting.get(link.macId)?.ws.readyState === OPEN) { end(SCREEN_CLOSE.notReady, "This Mac did not open its screen"); return; }
      if (renewing.get(link.macId) === pairedAt) renewing.delete(link.macId);
      end(SCREEN_CLOSE.macAway, "This Mac is not answering");
    }, openMs);
    opening.unref();
    let ticks = 0;
    const recheck = setInterval(() => {
      if (!deps.live(link.sessionId) || !line.allowed()) { end(SCREEN_CLOSE.notAllowed, "Viewer access ended"); return; }
      if (++ticks % Math.round(PING_MS / RECHECK_MS) === 0 && viewer.readyState === OPEN) viewer.ping();
    }, RECHECK_MS);
    recheck.unref();
    line.heard = (said) => {
      if (said.t === "opened" && !joined) {
        joined = true;
        clearTimeout(opening);
        note(link.macId, { screen: true, need: null });
        for (const chunk of held) mac.send(chunk);
        held.length = 0;
      } else if (said.t === "refused") {
        const found = factsOf(line, said);
        note(link.macId, found);
        end(SCREEN_CLOSE.notReady, found.screen ? "This Mac could not open its screen" : "This Mac's screen isn't ready");
      }
    };
    line.bytes = (data) => { if (joined && viewer.readyState === OPEN) viewer.send(data); };
    viewer.on("message", (data, binary) => {
      if (!binary) return;
      const chunk = asBuffer(data);
      if (joined) { if (mac.readyState === OPEN) mac.send(chunk); return; }
      heldBytes += chunk.length;
      if (heldBytes > MAX_WAITING_BYTES) end(SCREEN_CLOSE.notAllowed, "Too much before the screen opened");
      else held.push(chunk);
    });
    viewer.on("close", () => end(1000, "done"));
    viewer.on("error", () => end(1011, "viewer error"));
    mac.on("close", () => end(joined ? 1000 : SCREEN_CLOSE.macAway, "This Mac closed its screen"));
    send(mac, { t: "open", by: deps.label?.(link.sessionId) });
  };

  const askMacForAccess = (macId: string) => {
    const line = waiting.get(macId);
    if (!line || line.ws.readyState !== OPEN || line.silent || !line.allowed()) return;
    waiting.delete(macId);
    const askedAt = now();
    renewing.set(macId, askedAt);
    const mac = line.ws;
    let ended = false;
    const end = () => {
      if (ended) return;
      ended = true;
      clearTimeout(unanswered);
      sessions.delete(end);
      if (mac.readyState === OPEN) mac.close(1000, "done"); else mac.terminate();
    };
    const unanswered = setTimeout(() => {
      if (waiting.get(macId)?.ws.readyState !== OPEN && renewing.get(macId) === askedAt) renewing.delete(macId);
      end();
    }, openMs);
    unanswered.unref();
    sessions.add(end);
    line.heard = (said) => {
      if (said.t === "opened") { note(macId, { screen: true, need: null }); end(); }
      else if (said.t === "refused") { note(macId, factsOf(line, said)); end(); }
    };
    mac.on("close", end);
    send(mac, { t: "open" });
  };

  const owner = (auth: RequestAuth): string | null => {
    if (auth.kind !== "session" || !auth.scopes.includes("admin") || !deps.live(auth.session.id)) return null;
    return auth.session.id;
  };

  const route: RouteHandler = async ({ req, res, path, method, auth, json }) => {
    if ((path !== SCREENS_PATH && !path.startsWith(`${SCREENS_PATH}/`)) || !deps.cloudHome) return PASS;
    res.setHeader("cache-control", "private, no-store");
    const relay = RELAY.exec(path);
    if (relay) {
      if (method !== "GET") return json(res, 405, { error: "method not allowed" });
      const upgrade = pending.get(req);
      if (!upgrade) return json(res, 426, { error: "WebSocket upgrade required" });
      if (auth.kind !== "session" || !deps.live(auth.session.id) || !auth.scopes.includes("admin") || !isSameOrigin(req)) {
        return json(res, 403, { error: "Only your own Macs can share their screen with your later.dog Cloud." });
      }
      const computerId = relay[1]!.toLowerCase();
      const sessionId = auth.session.id;
      const secret = header(req, "x-laterdog-computer-secret");
      const mac = deps.lender(computerId, sessionId, secret);
      if (!mac) return json(res, 403, { error: "This Mac is not lent to your later.dog Cloud." });
      lenders.set(mac.id, sessionId);
      if (header(req, "upgrade").toLowerCase() !== "websocket" || !header(req, "sec-websocket-key")) return json(res, 400, { error: "Invalid WebSocket handshake" });
      if (stopped || upgrade.socket.destroyed) return;
      const allowed = () => deps.live(sessionId) && deps.lender(computerId, sessionId, secret)?.id === mac.id;
      upgrade.release();
      pending.delete(req);
      res.detachSocket(upgrade.socket);
      const head = upgrade.head;
      upgrade.head = Buffer.alloc(0);
      sockets.handleUpgrade(req, upgrade.socket, head, ws => takeMac(ws, mac, allowed));
      return;
    }
    const sessionId = owner(auth);
    if (!sessionId || !isSameOrigin(req)) return json(res, 403, { error: "Only your own devices can see your Macs' screens." });
    if (method === "GET" && path === SCREENS_PATH) {
      const macs = (await Promise.all(deps.known().map(mac => view(mac.id)))).filter((mac): mac is MacScreenState => mac !== null);
      return json(res, 200, { macs: macs.map(mac => lenders.get(mac.id) === sessionId ? { ...mac, here: true } : mac) });
    }
    const join = JOIN.exec(path);
    if (join) {
      if (method !== "POST") return json(res, 405, { error: "method not allowed" });
      const macId = join[1]!.toLowerCase();
      const state = await view(macId);
      if (!state) return json(res, 404, { error: "later.dog doesn't know this Mac." });
      if (!lineReady(macId)) return json(res, 409, { error: MAC_AWAY_WORDS, online: state.online, screen: state.screen });
      if (state.screen === false) {
        if (ASKABLE.has(state.need)) askMacForAccess(macId);
        return json(res, 409, { error: screenNeedWords(state.need, state.app), online: true, screen: false, need: state.need });
      }
      const { token, expires } = issue(macId, sessionId);
      const relative = screenLinkPath(macId, expires, token);
      const origin = requestOrigin(req);
      return json(res, 200, { joinUrl: origin ? `${origin}${relative}` : relative, name: state.name, screen: state.screen });
    }
    return json(res, 404, { error: "not found" });
  };

  const serveLink = async (req: IncomingMessage, res: ServerResponse, method: string, path: string, json: typeof sendJson): Promise<boolean> => {
    const match = deps.cloudHome ? LINK.exec(path) : null;
    if (!match) return false;
    res.setHeader("cache-control", "private, no-store");
    res.setHeader("referrer-policy", "no-referrer");
    if (method !== "GET") { json(res, 405, { error: "method not allowed" }); return true; }
    const macId = match[1]!.toLowerCase();
    const link = linkFor(macId, match[2]!, match[3]!);
    if (!link) { json(res, 404, { error: "This screen link ended. Open the Mac again from later.dog." }); return true; }
    if (match[4] === "status") {
      const found = lineReady(macId) ? await probe(macId) : null;
      const state = !found || !lineReady(macId) ? "sleeping" : found.screen === false ? "error" : "running";
      json(res, 200, { state, ...(found && state === "error" ? { problem: screenNeedWords(found.need, found.app) } : {}) });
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
    sockets.handleUpgrade(req, upgrade.socket, head, ws => pair(ws, link));
    return true;
  };

  const upgrades: UpgradeOwner = {
    owns: path => deps.cloudHome && (RELAY.test(path) || LINK.test(path)),
    stopped: () => stopped,
    pending,
  };

  return {
    route,
    serveLink,
    upgrades,
    list: async (): Promise<MacScreenState[]> => (await Promise.all(deps.known().map(mac => view(mac.id)))).filter((mac): mac is MacScreenState => mac !== null),
    close() {
      stopped = true;
      for (const stop of sessions) stop();
      for (const line of waiting.values()) line.ws.terminate();
      waiting.clear();
      for (const upgrade of pending.values()) upgrade.close();
      sockets.close();
    },
  };
}
