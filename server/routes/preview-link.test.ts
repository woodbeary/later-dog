import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import { runKey } from "../laterdog/computer-runs.ts";
import { PREVIEW_LINK_PATH, type PreviewComputer } from "../laterdog/preview-links.ts";
import type { InternalRouteContext } from "./internal.ts";
import { createPreviewLinkRoute } from "./preview-link.ts";
import { PASS } from "./table.ts";

function call(route: ReturnType<typeof createPreviewLinkRoute>, body: unknown, path = PREVIEW_LINK_PATH) {
  const answered: Array<{ status: number; body: unknown }> = [];
  const res = Object.assign(new EventEmitter(), { writableEnded: false });
  const done = route({
    res, path, method: "POST", sender: { id: "dog-1" }, threadId: "t1", capability: {},
    json: (_res: unknown, status: number, value: unknown) => { answered.push({ status, body: value }); },
    readBody: async () => body,
  } as unknown as InternalRouteContext);
  return { done, answered };
}

describe("the preview-link route", () => {
  const computer: PreviewComputer & { asked: unknown[] } = {
    id: "cmp_abc",
    asked: [],
    async open(input) {
      computer.asked.push(input);
      return { preview: { id: "pv_abcdefghijkl", url: "https://abcdefghijklmnopqrstuvwxyz234567abcdefghijkl.laterdog.page/", port: input.port, command: input.command, cwd: input.cwd ?? "/home/dog", createdAt: "2026-12-07T20:00:00.000Z", serving: { state: "answering" } }, created: true };
    },
    async list() { return []; },
    async close() {},
  };

  it("starts the server in the copy of the chat's working folder and answers the dog in words", async () => {
    const route = createPreviewLinkRoute({ owns: () => true, folders: () => ["/data/work/dog-1"], computer: async () => computer });
    const { done, answered } = call(route, { port: 5173, command: "pnpm dev" });
    await done;
    expect(computer.asked).toEqual([{ port: 5173, command: "pnpm dev", cwd: `/home/dog/runs/${runKey("/data/work/dog-1")}`, start: true }]);
    expect(answered).toEqual([{ status: 200, body: { text: expect.stringMatching(/^Ready: https:\/\//), failed: false } }]);
  });

  it("refuses a conversation that isn't the sender's and leaves other paths alone", async () => {
    const route = createPreviewLinkRoute({ owns: () => false, folders: () => [], computer: async () => computer });
    const refused = call(route, { action: "list" });
    await refused.done;
    expect(refused.answered).toEqual([{ status: 403, body: { error: "source conversation does not belong to sender" } }]);
    expect(await call(route, {}, "/api/internal/computer-run").done).toBe(PASS);
  });
});
