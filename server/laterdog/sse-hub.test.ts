import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it, vi } from "vitest";
import { SEES_EVERYTHING, VisibleSet } from "../bot-visibility.ts";
import type { RequestAuth } from "../request-auth.ts";
import { createSseHub } from "./sse-hub.ts";

class FakeSocket {
  timeout = -1;
  setTimeout(ms: number) {
    this.timeout = ms;
  }
}

class FakeReq extends EventEmitter {
  headers: Record<string, string | string[] | undefined>;
  socket = new FakeSocket();
  constructor(headers: Record<string, string | string[] | undefined> = {}) {
    super();
    this.headers = headers;
  }
}

class FakeRes extends EventEmitter {
  chunks: string[] = [];
  headers: Record<string, string> = {};
  status = 0;
  writableLength = 0;
  writableEnded = false;
  destroyed = false;
  writeHead(status: number, headers: Record<string, string>) {
    this.status = status;
    this.headers = headers;
    return this;
  }
  write(chunk: string) {
    this.chunks.push(chunk);
    return true;
  }
  end() {
    this.writableEnded = true;
    this.emit("finish");
  }
  destroy() {
    this.destroyed = true;
    this.emit("close");
  }
}

const loopbackAuth: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };

function makeHub(replayMax = 3) {
  const revalidateEmailSessions = vi.fn();
  const flushBotBroadcasts = vi.fn();
  const closeAuxiliaryStreams = vi.fn();
  const visibleAll = new VisibleSet([], [], SEES_EVERYTHING, () => undefined);
  const hub = createSseHub({
    streamId: "strm1234",
    replayMax,
    heartbeatMs: 60_000,
    revalidateEmailSessions,
    configForClient: (payload) => ({ ...payload, secret: undefined }),
    viewerFor: (auth) => (auth.scopes.includes("admin") ? SEES_EVERYTHING : { kind: "member", email: "guest@example.com" }),
    visibleTo: () => visibleAll,
    memberFrameContext: (visible) => ({
      visible,
      webhookBot: () => undefined,
      freshBot: () => undefined,
      freshGroup: () => undefined,
    }),
    listBotIds: () => [],
    listGroupIds: () => [],
    servedWindow: () => ({}),
    isSessionLive: () => true,
    flushBotBroadcasts,
    closeAuxiliaryStreams,
  });
  return { hub, revalidateEmailSessions, flushBotBroadcasts, closeAuxiliaryStreams };
}

describe("createSseHub", () => {
  it("replays buffered events in order across ring buffer wrap-around", () => {
    const { hub } = makeHub(3);
    hub.broadcast({ kind: "tick", n: 1 });
    hub.broadcast({ kind: "tick", n: 2 });
    hub.broadcast({ kind: "tick", n: 3 });
    hub.broadcast({ kind: "tick", n: 4 });

    const req = new FakeReq({ "last-event-id": "strm1234:1" }) as unknown as IncomingMessage;
    const res = new FakeRes() as unknown as ServerResponse;
    hub.attachClient(req, res, new URL("http://localhost/api/events"), loopbackAuth);
    const chunks = (res as unknown as FakeRes).chunks;
    expect(chunks[0]).toContain('"resumed":true');
    expect(chunks[0]).toContain('"cursor":"strm1234:4"');
    expect(chunks.slice(1).map((c) => JSON.parse(c.split("data: ")[1]!).n)).toEqual([2, 3, 4]);
    for (const c of hub.clients) c.close();
  });

  it("marks resumed false when cursor fell off the ring buffer", () => {
    const { hub } = makeHub(2);
    hub.broadcast({ kind: "tick", n: 1 });
    hub.broadcast({ kind: "tick", n: 2 });
    hub.broadcast({ kind: "tick", n: 3 });
    hub.broadcast({ kind: "tick", n: 4 });

    const req = new FakeReq({ "last-event-id": "strm1234:1" }) as unknown as IncomingMessage;
    const res = new FakeRes() as unknown as ServerResponse;
    hub.attachClient(req, res, new URL("http://localhost/api/events"), loopbackAuth);
    const chunks = (res as unknown as FakeRes).chunks;
    expect(chunks[0]).toContain('"resumed":false');
    expect(chunks).toHaveLength(1);
    for (const c of hub.clients) c.close();
  });

  it("skips JSON serialization for screen frames when no client subscribes to screens", () => {
    const { hub } = makeHub(5);
    const req = new FakeReq() as unknown as IncomingMessage;
    const res = new FakeRes() as unknown as ServerResponse;
    hub.attachClient(req, res, new URL("http://localhost/api/events?screens=off"), loopbackAuth);

    const toJSON = vi.fn(() => "huge-base64");
    hub.broadcast({ kind: "screen", png: { toJSON } });
    expect(toJSON).not.toHaveBeenCalled();

    const req2 = new FakeReq() as unknown as IncomingMessage;
    const res2 = new FakeRes() as unknown as ServerResponse;
    hub.attachClient(req2, res2, new URL("http://localhost/api/events"), loopbackAuth);
    hub.broadcast({ kind: "screen", png: { toJSON } });
    expect(toJSON).toHaveBeenCalledTimes(1);
    for (const c of hub.clients) c.close();
  });

  it("closes member streams on audience change and blocks stale member replay", () => {
    const { hub, flushBotBroadcasts } = makeHub(10);
    const memberAuth: RequestAuth = {
      kind: "session",
      via: "bearer",
      scopes: ["client"],
      session: { id: "sess-1", label: "Member", email: "guest@example.com", scopes: ["client"], createdAt: 1, lastSeenAt: 1, expiresAt: Date.now() + 60_000, tokenHash: "h" },
    };
    const req = new FakeReq() as unknown as IncomingMessage;
    const res = new FakeRes() as unknown as ServerResponse;
    hub.attachClient(req, res, new URL("http://localhost/api/events"), memberAuth);
    hub.broadcast({ kind: "tick", n: 1 });
    hub.audienceChanged();
    expect(flushBotBroadcasts).toHaveBeenCalledTimes(1);
    expect(hub.clients.size).toBe(0);

    const req2 = new FakeReq({ "last-event-id": "strm1234:1" }) as unknown as IncomingMessage;
    const res2 = new FakeRes() as unknown as ServerResponse;
    hub.attachClient(req2, res2, new URL("http://localhost/api/events"), memberAuth);
    expect((res2 as unknown as FakeRes).chunks[0]).toContain('"resumed":false');
    for (const c of hub.clients) c.close();
  });

  it("closes matching session streams and invokes auxiliary stream cleanup", () => {
    const { hub, closeAuxiliaryStreams } = makeHub(5);
    const sessionAuth: RequestAuth = {
      kind: "session",
      via: "bearer",
      scopes: ["admin", "client"],
      session: { id: "sess-2", label: "Admin", scopes: ["admin", "client"], createdAt: 1, lastSeenAt: 1, expiresAt: Date.now() + 60_000, tokenHash: "h" },
    };
    const req = new FakeReq() as unknown as IncomingMessage;
    const res = new FakeRes() as unknown as ServerResponse;
    hub.attachClient(req, res, new URL("http://localhost/api/events"), sessionAuth);
    expect(hub.clients.size).toBe(1);
    hub.closeSessionStreams("sess-2");
    expect(closeAuxiliaryStreams).toHaveBeenCalledWith("sess-2");
    expect(hub.clients.size).toBe(0);
  });
});
