import { afterEach, describe, expect, it } from "vitest";
import { Worker } from "node:worker_threads";
import { WindowChatReader } from "./window-chat-reader.ts";

const STUB = `
const { parentPort, workerData } = require("node:worker_threads");
const { createServer } = require("node:http");
const chats = workerData.chats;
const server = createServer((request, response) => {
  let body = "";
  request.on("data", (chunk) => { body += chunk; });
  request.on("end", () => {
    const token = String(request.headers.authorization || "").replace("Bearer ", "");
    const claims = JSON.parse(Buffer.from(token.split(".")[1] || "", "base64url").toString() || "{}");
    parentPort.postMessage({ asked: [claims.c, claims.d] });
    if (workerData.silent) return;
    const after = JSON.parse(body).after;
    const all = (chats[claims.c] || []).map((id, index) => ({ id, at: index, json: JSON.stringify({ id }), ord: index + 1 })).filter((row) => row.ord > after);
    const rows = all.slice(0, 500);
    setTimeout(() => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ rows, more: all.length > rows.length, leaf: (chats[claims.c] || []).at(-1) || null }));
    }, workerData.delayMs);
  });
});
server.listen(0, "127.0.0.1", () => parentPort.postMessage({ port: server.address().port }));
`;

const stops: Array<() => unknown> = [];
afterEach(async () => { for (const stop of stops.splice(0)) await stop(); });

async function objectsOffThread(chats: Record<string, string[]>, options: { delayMs?: number; silent?: boolean } = {}) {
  const asked: string[][] = [];
  const worker = new Worker(STUB, { eval: true, workerData: { chats, delayMs: options.delayMs ?? 0, silent: options.silent ?? false } });
  stops.push(() => worker.terminate());
  const port = await new Promise<number>((resolve) => worker.on("message", (message: { port?: number; asked?: string[] }) => {
    if (message.port) resolve(message.port);
    if (message.asked) asked.push(message.asked);
  }));
  return { origin: `http://127.0.0.1:${port}`, asked };
}

function reader(origin: string, waitMs?: number) {
  const made = new WindowChatReader({ origin, home: "h-test-home", bootstrapSecret: "s".repeat(48), dogOf: (chat) => `dog-of-${chat}`, waitMs });
  stops.push(() => made.close());
  return made;
}

describe("reading whole chats from their chat objects off the main thread", () => {
  it("fetches every page of a chat with that chat's own pass", async () => {
    const long = Array.from({ length: 1_203 }, (_, n) => `l${n}`);
    const { origin, asked } = await objectsOffThread({ long, short: ["s1"] });
    const read = reader(origin);
    const [whole, short] = await Promise.all([read.fetch("long"), read.fetch("short")]);
    expect(whole.rows.map((row) => row.id)).toEqual(long);
    expect(whole.leaf).toBe("l1202");
    expect(short).toEqual({ rows: [{ id: "s1", json: JSON.stringify({ id: "s1" }) }], leaf: "s1" });
    expect(asked.filter(([chat]) => chat === "long")).toEqual([["long", "dog-of-long"], ["long", "dog-of-long"], ["long", "dog-of-long"]]);
    expect(read.state()).toMatchObject({ fetched: 2, failed: 0, waited: 0 });
  });

  it("hands a chat to a caller that cannot wait for a promise, while the fetch runs in the worker", async () => {
    const { origin } = await objectsOffThread({ c: ["a", "b", "c"] }, { delayMs: 150 });
    const read = reader(origin);
    const started = Date.now();
    const chat = read.readNow("c");
    expect(chat?.rows.map((row) => row.id)).toEqual(["a", "b", "c"]);
    expect(chat?.leaf).toBe("c");
    expect(Date.now() - started).toBeGreaterThanOrEqual(100);
    expect(read.state()).toMatchObject({ fetched: 1, waited: 1 });
    expect(read.state().waitedMs.max).toBeGreaterThanOrEqual(100);
  });

  it("gives up waiting after its limit and says so, and the later answer still settles the fetch", async () => {
    const { origin } = await objectsOffThread({ c: ["a"] }, { silent: true });
    const read = reader(origin, 200);
    expect(read.readNow("c")).toBeNull();
    expect(read.state()).toMatchObject({ waited: 1, timedOut: 1 });
    read.close();
    await expect(read.fetch("c")).rejects.toThrow("stopped");
  });
});
