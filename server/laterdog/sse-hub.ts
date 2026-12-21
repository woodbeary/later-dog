import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  frameForMember,
  noteSeen,
  type FrameContext,
  type StreamSeen,
  type Viewer,
  type VisibleSet,
} from "../bot-visibility.ts";
import type { RequestAuth } from "../request-auth.ts";
import { deliverSseFrame, keepSseAlive } from "../sse-fanout.ts";
import { openStreamWatch, streamWatchSkips } from "../stream-watch.ts";

export interface SseClient {
  res: ServerResponse;
  admin: boolean;
  screens: boolean;
  sessionId?: string;
  backpressured: boolean;
  viewer: Viewer;
  seen: StreamSeen;
  watchId?: string;
  watch?: Set<string>;
  close: () => void;
}

interface ReplayEntry {
  seq: number;
  kind: string;
  frame: string | null;
  clientFrame: string | null;
  payload: Record<string, unknown> | null;
}

export interface SseHubDeps {
  streamId?: string;
  replayMax?: number;
  heartbeatMs: number;
  revalidateEmailSessions(): void;
  configForClient(payload: Record<string, unknown>): Record<string, unknown>;
  viewerFor(auth: RequestAuth): Viewer;
  visibleTo(viewer: Viewer): VisibleSet;
  memberFrameContext(visible: VisibleSet): FrameContext;
  listBotIds(): readonly string[];
  listGroupIds(): readonly string[];
  servedWindow(): { window?: string };
  isSessionLive(sessionId: string): boolean;
  flushBotBroadcasts(): void;
  closeAuxiliaryStreams?(sessionId: string): void;
}

export interface SseHub {
  readonly streamId: string;
  readonly clients: Set<SseClient>;
  broadcast(payload: Record<string, unknown>, options?: { adminOnly?: boolean }): void;
  audienceChanged(): void;
  closeSessionStreams(sessionId: string): void;
  attachClient(req: IncomingMessage, res: ServerResponse, url: URL, auth: RequestAuth): void;
}

const wants = (client: SseClient, kind: string) => kind !== "screen" || client.screens;

export function createSseHub(deps: SseHubDeps): SseHub {
  const streamId = deps.streamId ?? randomUUID().slice(0, 8);
  const replayMax = deps.replayMax ?? 500;
  const clients = new Set<SseClient>();
  const ring: Array<ReplayEntry | undefined> = Array.from({ length: replayMax });
  let ringHead = 0;
  let ringCount = 0;
  let lastSeq = 0;
  let audienceChangedAt = 0;

  const pushReplay = (entry: ReplayEntry): void => {
    if (replayMax <= 0) return;
    if (ringCount < replayMax) {
      ring[(ringHead + ringCount) % replayMax] = entry;
      ringCount += 1;
    } else {
      ring[ringHead] = entry;
      ringHead = (ringHead + 1) % replayMax;
    }
  };

  const oldestReplaySeq = (): number | null => (ringCount > 0 ? ring[ringHead]!.seq : null);

  const cursorSeq = (raw: string | string[] | undefined): number | null => {
    const value = Array.isArray(raw) ? raw[0] : raw;
    if (!value) return null;
    const [stream, seq] = value.split(":");
    if (stream !== streamId) return null;
    const parsed = Number(seq);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
  };

  const memberFrame = (
    client: SseClient,
    seq: number,
    payload: Record<string, unknown>,
    clientFrame: string | null,
  ): string | null => {
    if (clientFrame === null) return null;
    if (client.viewer.kind === "all") return clientFrame;
    const visible = deps.visibleTo(client.viewer);
    if (visible.everything) {
      noteSeen(payload, client.seen);
      return clientFrame;
    }
    const narrowed = frameForMember(payload, deps.memberFrameContext(visible), client.seen);
    if (!narrowed) return null;
    return narrowed === payload ? clientFrame : `id: ${streamId}:${seq}\ndata: ${JSON.stringify({ ...narrowed, seq })}\n\n`;
  };

  const broadcast = (payload: Record<string, unknown>, options: { adminOnly?: boolean } = {}): void => {
    deps.revalidateEmailSessions();
    const seq = ++lastSeq;
    const kind = String(payload.kind ?? "");
    if (kind === "screen") {
      pushReplay({ seq, kind, frame: null, clientFrame: null, payload: null });
      let hasScreenSubscriber = false;
      for (const client of clients) {
        if (client.screens) {
          hasScreenSubscriber = true;
          break;
        }
      }
      if (!hasScreenSubscriber) return;
      const frame = `id: ${streamId}:${seq}\ndata: ${JSON.stringify({ ...payload, seq })}\n\n`;
      const clientFrame = options.adminOnly ? null : frame;
      for (const client of Array.from(clients)) {
        if (!client.screens || streamWatchSkips(client, payload)) continue;
        const out = client.admin ? frame : clientFrame === null ? null : memberFrame(client, seq, payload, clientFrame);
        if (out === null) continue;
        if (deliverSseFrame(client, kind, out) === "disconnected") client.close();
      }
      return;
    }
    const frame = `id: ${streamId}:${seq}\ndata: ${JSON.stringify({ ...payload, seq })}\n\n`;
    const clientFrame = options.adminOnly
      ? null
      : kind === "config"
        ? `id: ${streamId}:${seq}\ndata: ${JSON.stringify({ ...deps.configForClient(payload), seq })}\n\n`
        : frame;
    pushReplay({ seq, kind, frame, clientFrame, payload });
    if (clients.size === 0) return;
    for (const client of Array.from(clients)) {
      if (!wants(client, kind) || streamWatchSkips(client, payload)) continue;
      const out = client.admin ? frame : clientFrame === null ? null : memberFrame(client, seq, payload, clientFrame);
      if (out === null) continue;
      if (deliverSseFrame(client, kind, out) === "disconnected") client.close();
    }
  };

  const audienceChanged = (): void => {
    deps.flushBotBroadcasts();
    audienceChangedAt = lastSeq;
    for (const client of clients) {
      if (client.viewer.kind === "member") client.close();
    }
  };

  const closeSessionStreams = (sessionId: string): void => {
    deps.closeAuxiliaryStreams?.(sessionId);
    for (const client of clients) {
      if (client.sessionId === sessionId) client.close();
    }
  };

  const attachClient = (req: IncomingMessage, res: ServerResponse, url: URL, auth: RequestAuth): void => {
    const viewer = deps.viewerFor(auth);
    const visibleNow = deps.visibleTo(viewer);
    const client: SseClient = {
      res,
      admin: auth.scopes.includes("admin"),
      screens: url.searchParams.get("screens") !== "off",
      backpressured: false,
      viewer,
      seen: viewer.kind === "all" ? { bots: new Set(), groups: new Set() } : {
        bots: new Set(deps.listBotIds().filter((id) => visibleNow.bot(id))),
        groups: new Set(deps.listGroupIds().filter((id) => visibleNow.group(id))),
      },
      close: () => {},
    };
    if (auth.kind === "session") client.sessionId = auth.session.id;
    openStreamWatch(client, url.searchParams);
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });

    const since =
      cursorSeq(req.headers["last-event-id"]) ??
      cursorSeq(url.searchParams.get("since") ?? undefined);
    const oldest = oldestReplaySeq();
    const resumed =
      since !== null &&
      since <= lastSeq &&
      (oldest === null ? since === lastSeq : oldest <= since + 1) &&
      !(viewer.kind === "member" && audienceChangedAt > 0 && since <= audienceChangedAt);
    res.write(
      `data: ${JSON.stringify({
        kind: "hello",
        cursor: `${streamId}:${lastSeq}`,
        resumed,
        ...deps.servedWindow(),
        ...(client.watchId ? { watch: client.watchId } : {}),
      })}\n\n`,
    );
    if (resumed) {
      for (let i = 0; i < ringCount; i += 1) {
        const buffered = ring[(ringHead + i) % replayMax]!;
        if (buffered.seq <= since || !wants(client, buffered.kind) || (buffered.payload && streamWatchSkips(client, buffered.payload))) continue;
        const frame = client.admin
          ? buffered.frame
          : buffered.payload
            ? memberFrame(client, buffered.seq, buffered.payload, buffered.clientFrame)
            : buffered.clientFrame;
        if (frame) res.write(frame);
      }
    }

    clients.add(client);
    req.socket.setTimeout(0);
    client.close = keepSseAlive(req, client, {
      heartbeatMs: deps.heartbeatMs,
      live: () => !client.sessionId || deps.isSessionLive(client.sessionId),
      onClose: () => clients.delete(client),
    });
  };

  return {
    streamId,
    clients,
    broadcast,
    audienceChanged,
    closeSessionStreams,
    attachClient,
  };
}
