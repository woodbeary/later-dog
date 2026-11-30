import { describe, expect, it } from "vitest";

import { createThreadHistoryRoutes } from "./thread-history.ts";
import { PASS } from "./table.ts";

function harness(kept = true, fail = false) {
  const asked: Array<[string, number | null, number]> = [];
  const handler = createThreadHistoryRoutes({
    known: (threadId) => threadId === "chat",
    kept: () => kept,
    pageBefore: async (threadId, before, limit) => {
      asked.push([threadId, before, limit]);
      if (fail) throw new Error("object asleep");
      return { rows: [{ id: "m1", json: JSON.stringify({ id: "m1", text: "hi" }), ord: 3 }] as never, more: true, leaf: "m1" };
    },
    message: (json) => ({ ...JSON.parse(json), slim: true }),
    defaultPage: 50,
  });
  const call = async (method: string, target: string) => {
    let answer: { status: number; body: unknown } | null = null;
    const url = new URL(`http://x${target}`);
    const result = await handler({ req: {} as never, res: {} as never, url, path: url.pathname, method, auth: {} as never,
      json: ((_res: unknown, status: number, body: unknown) => { answer = { status, body }; }) as never, readBody: async () => ({}) });
    return result === PASS ? PASS : answer;
  };
  return { call, asked };
}

describe("a chat's kept history", () => {
  it("pages back from a cursor with the default or asked size, and answers plainly when it cannot", async () => {
    const { call, asked } = harness();
    expect(await call("GET", "/api/threads/chat/history?before=9&limit=5")).toEqual({ status: 200,
      body: { source: "chat-object", more: true, activeLeafId: "m1", messages: [{ id: "m1", text: "hi", slim: true, ord: 3 }] } });
    await call("GET", "/api/threads/chat/history");
    expect(asked).toEqual([["chat", 9, 5], ["chat", null, 50]]);
    expect(await call("GET", "/api/threads/chat/history?before=x")).toMatchObject({ status: 400 });
    expect(await call("GET", "/api/threads/other/history")).toMatchObject({ status: 404 });
    expect(await harness(false).call("GET", "/api/threads/chat/history")).toMatchObject({ status: 409 });
    expect(await harness(true, true).call("GET", "/api/threads/chat/history")).toMatchObject({ status: 503 });
    expect(await call("POST", "/api/threads/chat/history")).toBe(PASS);
  });
});
