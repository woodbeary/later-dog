import { ServerResponse, type IncomingMessage, type Server } from "node:http";
import { Socket } from "node:net";

export interface PendingUpgrade { socket: Socket; head: Buffer; release: () => void; close: () => void }

export interface UpgradeOwner {
  owns(path: string): boolean;
  stopped(): boolean;
  pending: Map<IncomingMessage, PendingUpgrade>;
}

const HANDSHAKE_MS = 10_000;
const MAX_HEAD = 64 * 1024;

export function attachUpgrades(
  server: Server,
  handle: (req: IncomingMessage, res: ServerResponse) => Promise<unknown>,
  owners: readonly UpgradeOwner[],
): void {
  server.on("upgrade", (req: IncomingMessage, socket: unknown, head: Buffer) => {
    if (!(socket instanceof Socket)) { (socket as { destroy?: () => void }).destroy?.(); return; }
    let path: string | null = null;
    try { path = new URL(req.url ?? "", "http://localhost").pathname; } catch {}
    const owner = path === null ? undefined : owners.find(candidate => candidate.owns(path));
    if (owner?.stopped()) { socket.destroy(); return; }
    const res = new ServerResponse(req);
    res.assignSocket(socket);
    res.setHeader("connection", "close");
    socket.on("error", () => socket.destroy());
    res.once("finish", () => socket.end(() => socket.destroy()));
    if (path === null) { res.writeHead(400).end(); return; }
    if (!owner) { res.writeHead(404).end(); return; }
    const upgrade: PendingUpgrade = { socket, head, release: () => socket.off("data", buffer), close: () => socket.destroy() };
    const buffer = (data: Buffer) => {
      if (upgrade.head.length + data.length > MAX_HEAD) socket.destroy();
      else upgrade.head = Buffer.concat([upgrade.head, data]);
    };
    socket.on("data", buffer);
    socket.once("end", () => socket.destroy());
    socket.once("close", () => { upgrade.release(); owner.pending.delete(req); });
    owner.pending.set(req, upgrade);
    const timeout = setTimeout(() => socket.destroy(), HANDSHAKE_MS);
    timeout.unref();
    socket.once("close", () => clearTimeout(timeout));
    void handle(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500).end();
      else socket.destroy();
    }).finally(() => clearTimeout(timeout));
  });
}
