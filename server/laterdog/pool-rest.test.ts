import { EventEmitter } from "node:events";
import type WebSocket from "ws";
import { expect, it } from "vitest";
import { attachPool, poolLink } from "./pool-opener.ts";

const quiet = { pingMs: 60_000, silentMs: 120_000 };

function fakeSocket() {
  const sent: Array<Buffer | string> = [];
  const socket = Object.assign(new EventEmitter(), {
    OPEN: 1, readyState: 1, sent,
    send: (data: Buffer | string) => { sent.push(data); },
    close: () => {}, ping: () => {},
    terminate: () => { socket.readyState = 3; },
  });
  return socket;
}

async function attached() {
  const socket = fakeSocket();
  const waiting = attachPool(socket as unknown as WebSocket);
  socket.emit("message", Buffer.from(JSON.stringify({ channel: "attached", chat: "c", buffered: 0, numbered: true, engine: "41-1", input: 0, missed: 0 })), false);
  return { socket, ws: await waiting };
}

const said = (socket: ReturnType<typeof fakeSocket>) => socket.sent.filter((data): data is string => typeof data === "string").map((text) => (JSON.parse(text) as { channel: string }).channel);

it("tells the pool when the home holds the engine at rest and when it wakes it, once each, and again after the stream comes back", async () => {
  const first = await attached();
  let next: Awaited<ReturnType<typeof attached>> | undefined;
  const link = poolLink(first.ws, async () => true, quiet, undefined, async () => {
    next = await attached();
    return next.ws;
  });
  link.rest(true);
  link.rest(true);
  link.rest(false);
  link.rest(true);
  expect(said(first.socket)).toEqual(["rest", "wake", "rest"]);
  first.socket.readyState = 3;
  first.socket.emit("close");
  await new Promise((resolve) => link.once("diagnostic", resolve));
  expect(said(next!.socket)).toContain("rest");
  link.send("hello");
  link.rest(true);
  expect(said(next!.socket).filter((channel) => channel === "rest")).toHaveLength(2);
  link.close();
}, 10_000);
