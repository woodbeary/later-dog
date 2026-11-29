import { EventEmitter } from "node:events";
import type WebSocket from "ws";
import { expect, it } from "vitest";
import { attachPool, POOL_ACK_BYTES, poolLink, poolStreamCounts } from "./pool-opener.ts";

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
type Fake = ReturnType<typeof fakeSocket>;

const hello = (fields: Record<string, unknown> = {}) => Buffer.from(JSON.stringify({ channel: "attached", chat: "c", buffered: 0, numbered: true, engine: "41-1", input: 0, missed: 0, ...fields }));
const out = (seq: number, text: string, channel = 1) => {
  const head = Buffer.alloc(9);
  head[0] = channel;
  head.writeBigUInt64BE(BigInt(seq), 1);
  return Buffer.concat([head, Buffer.from(text)]);
};
const inputs = (socket: Fake) => socket.sent.filter((data): data is Buffer => Buffer.isBuffer(data)).map((frame) => [Number(frame.readBigUInt64BE(0)), frame.subarray(8).toString()]);
const texts = (socket: Fake) => socket.sent.filter((data): data is string => typeof data === "string").map((text) => JSON.parse(text));

async function attached(fields?: Record<string, unknown>, ...frames: Buffer[]) {
  const socket = fakeSocket();
  const waiting = attachPool(socket as unknown as WebSocket);
  socket.emit("message", hello(fields), false);
  for (const frame of frames) socket.emit("message", frame, true);
  return { socket, ws: await waiting };
}

function listen(link: EventEmitter) {
  const lines: string[] = [];
  link.on("line", (line: string) => lines.push(line));
  return lines;
}

it("keeps frames that arrive with the hello until the link reads them, in order", async () => {
  const { ws } = await attached(undefined, out(1, "{\"a\":1}\n{\"b\""), out(2, ":2}\n"));
  const lines = listen(poolLink(ws, async () => true, quiet));
  await Promise.resolve();
  expect(lines).toEqual(['{"a":1}', '{"b":2}']);
});

it("drops a frame it already read and ends the link as lost when frames are missing", async () => {
  const { socket, ws } = await attached();
  const lost: string[] = [];
  const before = poolStreamCounts();
  const link = poolLink(ws, async () => false, quiet, (why) => lost.push(why));
  const lines = listen(link);
  for (const frame of [out(1, "one\n"), out(2, "two\n"), out(2, "two\n"), out(1, "one\n"), out(3, "three\n")]) socket.emit("message", frame, true);
  expect(lines).toEqual(["one", "two", "three"]);
  expect(poolStreamCounts().duplicatesDropped - before.duplicatesDropped).toBe(2);
  expect(poolStreamCounts().numbered - before.numbered).toBe(1);
  const why = new Promise((resolve) => link.once("close", resolve));
  socket.emit("message", out(5, "five\n"), true);
  expect(await why).toBe("the pool stream skipped output frames 4 to 4");
  expect(lost).toEqual(["the pool stream skipped output frames 4 to 4"]);
  expect(lines).toEqual(["one", "two", "three"]);
});

it("numbers what it sends, forgets what the pool confirmed, and after a drop resumes from the last frame it read and resends only what the pool never got", async () => {
  const first = await attached();
  const asked: number[] = [];
  let next: Awaited<ReturnType<typeof attached>> | undefined;
  const link = poolLink(first.ws, async () => true, quiet, undefined, async (from) => {
    asked.push(from);
    next = await attached({ input: 1 }, out(3, "three\n"));
    return next.ws;
  });
  const lines = listen(link);
  link.send("a");
  link.send("b");
  expect(inputs(first.socket)).toEqual([[1, "a\n"], [2, "b\n"]]);
  first.socket.emit("message", Buffer.from(JSON.stringify({ channel: "ack", input: 1 })), false);
  first.socket.emit("message", out(1, "one\n"), true);
  first.socket.emit("message", out(2, "two\n"), true);
  first.socket.readyState = 3;
  first.socket.emit("close");
  link.send("c");
  const reattached = new Promise((resolve) => link.once("diagnostic", resolve));
  await reattached;
  expect(asked).toEqual([2]);
  expect(lines).toEqual(["one", "two", "three"]);
  expect(inputs(next!.socket)).toEqual([[2, "b\n"], [3, "c\n"]]);
  expect(texts(next!.socket)).toContainEqual({ channel: "ack", output: 3 });
  next!.socket.emit("message", out(4, "four\n"), true);
  expect(lines).toEqual(["one", "two", "three", "four"]);
  link.close();
}, 10_000);

it("ends the link as lost instead of carrying on when the pool lost frames or gave it a different engine", async () => {
  for (const [fields, reason] of [[{ missed: 2 }, "the pool no longer held 2 output frames"], [{ engine: "77-2" }, "the pool engine changed while its stream was away"]] as const) {
    const first = await attached();
    const lost: string[] = [];
    const link = poolLink(first.ws, async () => false, quiet, (why) => lost.push(why), async () => (await attached(fields)).ws);
    const why = new Promise((resolve) => link.once("close", resolve));
    first.socket.readyState = 3;
    first.socket.emit("close");
    expect(await why).toBe(reason);
    expect(lost).toEqual([reason]);
  }
}, 10_000);

it("confirms the output it read so the pool can let it go", async () => {
  const { socket, ws } = await attached();
  const link = poolLink(ws, async () => true, quiet);
  socket.emit("message", out(1, "one\n"), true);
  expect(texts(socket)).toEqual([]);
  socket.emit("message", out(2, `${"x".repeat(POOL_ACK_BYTES)}\n`), true);
  expect(texts(socket)).toEqual([{ channel: "ack", output: 2 }]);
  link.close();
});
