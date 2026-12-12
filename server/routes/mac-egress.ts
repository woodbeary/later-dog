import type { IncomingMessage } from "node:http";
import { WebSocketServer, type WebSocket } from "ws";
import type { EgressMac } from "../mac-egress.ts";
import { isSameOrigin, type RequestAuth } from "../request-auth.ts";
import { PASS, type RouteHandler } from "./table.ts";
import type { PendingUpgrade, UpgradeOwner } from "./upgrades.ts";

const ROUTE = /^\/api\/egress\/mac\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const TUNNEL_PATHS = "/api/egress/";
const MAX_MESSAGE = 1 << 20;

export function isMacEgressTunnelPath(path: string): boolean {
  return path.startsWith(TUNNEL_PATHS);
}

export interface MacEgressTunnelDeps {
  cloudHome: boolean;
  live(sessionId: string): boolean;
  lender(computerId: string, sessionId: string, secret: string): EgressMac | null;
  accept(ws: WebSocket, mac: EgressMac, allowed: () => boolean): void;
}

const header = (req: IncomingMessage, name: string) => {
  const value = req.headers[name];
  return typeof value === "string" ? value : "";
};

export function createMacEgressTunnel(deps: MacEgressTunnelDeps): { route: RouteHandler; upgrades: UpgradeOwner; close(): void } {
  const pending = new Map<IncomingMessage, PendingUpgrade>();
  const sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE, perMessageDeflate: false });
  let stopped = false;

  const refuse = (auth: RequestAuth, req: IncomingMessage, computerId: string): { status: number; error: string } | EgressMac => {
    if (auth.kind !== "session") return { status: 403, error: "Pair this Mac with later.dog first" };
    if (!deps.live(auth.session.id)) return { status: 401, error: "Session ended" };
    if (!auth.scopes.includes("admin")) return { status: 403, error: "Only your own Macs can share their internet with your later.dog Cloud." };
    if (!isSameOrigin(req)) return { status: 403, error: "forbidden" };
    const mac = deps.lender(computerId, auth.session.id, header(req, "x-laterdog-computer-secret"));
    return mac ?? { status: 403, error: "This Mac is not lent to your later.dog Cloud." };
  };

  const route: RouteHandler = async ({ req, res, path, method, auth, json }) => {
    const match = ROUTE.exec(path);
    if (!match || !deps.cloudHome) return PASS;
    res.setHeader("cache-control", "no-store");
    if (method !== "GET") return json(res, 405, { error: "method not allowed" });
    const upgrade = pending.get(req);
    if (!upgrade) return json(res, 426, { error: "WebSocket upgrade required" });
    const computerId = match[1]!;
    const verdict = refuse(auth, req, computerId);
    if ("status" in verdict) return json(res, verdict.status, { error: verdict.error });
    const sessionId = auth.kind === "session" ? auth.session.id : "";
    const secret = header(req, "x-laterdog-computer-secret");
    const allowed = () => deps.live(sessionId) && deps.lender(computerId, sessionId, secret)?.id === verdict.id;
    if (header(req, "upgrade").toLowerCase() !== "websocket" || !header(req, "sec-websocket-key")) return json(res, 400, { error: "Invalid WebSocket handshake" });
    if (stopped || upgrade.socket.destroyed) return;
    upgrade.release();
    pending.delete(req);
    res.detachSocket(upgrade.socket);
    const head = upgrade.head;
    upgrade.head = Buffer.alloc(0);
    sockets.handleUpgrade(req, upgrade.socket, head, ws => deps.accept(ws, { id: verdict.id, name: verdict.name }, allowed));
  };

  return {
    route,
    upgrades: { owns: path => deps.cloudHome && ROUTE.test(path), stopped: () => stopped, pending },
    close() {
      stopped = true;
      for (const upgrade of pending.values()) upgrade.close();
      sockets.close();
    },
  };
}
