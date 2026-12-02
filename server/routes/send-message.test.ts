import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { BotRecord } from "../store.ts";
import { json, readBody } from "../harness/http.ts";
import { dispatchInternalRoutes } from "./internal.ts";
import { createSendMessageRoute, SEND_MESSAGE_PATH, SEND_MESSAGE_PER_TURN } from "./send-message.ts";

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
});

async function serve({ active = true, turn = "turn-1" as string | null } = {}) {
  const sent: Array<{ botId: string; threadId: string; turnId: string; text: string }> = [];
  const routes = [createSendMessageRoute({
    liveTurn: () => turn ?? undefined,
    send: (botId, threadId, turnId, text) => sent.push({ botId, threadId, turnId, text }),
    active: () => active,
  })];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    try {
      const handled = await dispatchInternalRoutes(routes, {
        req, res, url, path: url.pathname, method: req.method ?? "GET", json,
        sender: { id: "dog-1", name: "Rex" } as BotRecord, threadId: "thread-1", capability: {}, readBody: () => readBody(req),
      });
      if (!handled) json(res, 404, { from: "inline routes" });
    } catch (error) {
      json(res, (error as { status?: number }).status ?? 500, { error: (error as Error).message });
    }
  });
  servers.push(server);
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (body: unknown) => {
    const response = await fetch(`${base}${SEND_MESSAGE_PATH}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() as { text?: string; error?: string } };
  };
  return { call, sent };
}

describe(`POST ${SEND_MESSAGE_PATH}`, () => {
  it("sends the text as its own message in the live turn", async () => {
    const { call, sent } = await serve();
    const answer = await call({ text: "  Found it.  " });
    expect(answer.status).toBe(200);
    expect(sent).toEqual([{ botId: "dog-1", threadId: "thread-1", turnId: "turn-1", text: "Found it." }]);
  });

  it("refuses empty or overlong text", async () => {
    const { call, sent } = await serve();
    expect((await call({ text: " " })).status).toBe(400);
    expect((await call({ text: "x".repeat(2001) })).status).toBe(400);
    expect(sent).toEqual([]);
  });

  it("refuses once the turn has ended", async () => {
    const { call, sent } = await serve({ turn: null });
    const answer = await call({ text: "late" });
    expect(answer.status).toBe(409);
    expect(answer.body.error).toMatch(/reply instead/);
    expect(sent).toEqual([]);
  });

  it("refuses an expired turn capability", async () => {
    const { call, sent } = await serve({ active: false });
    expect((await call({ text: "hi" })).status).toBe(401);
    expect(sent).toEqual([]);
  });

  it("caps the messages one turn can send", async () => {
    const { call, sent } = await serve();
    for (let i = 0; i < SEND_MESSAGE_PER_TURN; i += 1) expect((await call({ text: `part ${i}` })).status).toBe(200);
    expect((await call({ text: "one more" })).status).toBe(429);
    expect(sent).toHaveLength(SEND_MESSAGE_PER_TURN);
  });
});
