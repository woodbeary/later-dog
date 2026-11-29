import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import type { RequestAuth } from "../request-auth.ts";
import type { TaskMachineSetting } from "../laterdog/task-machines.ts";
import { createTaskMachineRoutes } from "./task-machines.ts";
import type { RouteContext } from "./table.ts";

function call(body: unknown) {
  const configured: Array<Record<string, number>> = [];
  let saved: TaskMachineSetting = { enabled: false };
  const route = createTaskMachineRoutes({
    read: () => saved,
    save: (setting) => (saved = setting),
    line: async () => ({ settings: configured.at(-1) ?? {} }),
    configure: async (settings) => { configured.push(settings as Record<string, number>); return {}; },
  });
  const answer: { status?: number; body?: unknown } = {};
  const ctx = {
    req: {} as IncomingMessage,
    res: {} as ServerResponse,
    url: new URL("http://home/api/task-machines"),
    path: "/api/task-machines",
    method: "PUT",
    auth: { scopes: ["admin"] } as unknown as RequestAuth,
    json: ((_res: ServerResponse, status: number, value: unknown) => { answer.status = status; answer.body = value; }) as RouteContext["json"],
    readBody: (async () => body) as unknown as RouteContext["readBody"],
  } satisfies RouteContext;
  return route(ctx).then(() => ({ ...answer, configured }));
}

describe("the task machines setting", () => {
  it("passes a ceiling on to the task line, so machines grow past the cap while tasks wait", async () => {
    const result = await call({ enabled: true, ceiling: 40 });
    expect(result.status).toBe(200);
    expect(result.configured).toEqual([{ ceiling: 40 }]);
  });

  it("passes cap, ceiling and idle minutes together and refuses a ceiling over 100", async () => {
    expect((await call({ enabled: true, cap: 10, ceiling: 40, idleMinutes: 5 })).configured).toEqual([{ cap: 10, ceiling: 40, idleMinutes: 5 }]);
    expect((await call({ enabled: true, ceiling: 101 })).status).toBe(400);
  });
});
