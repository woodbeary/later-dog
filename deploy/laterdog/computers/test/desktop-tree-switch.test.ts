import { afterEach, describe, expect, it, vi } from "vitest";
import { OWNER_KEY, apiRequest, body, world } from "./fakes";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(
      readonly ctx: unknown,
      readonly env: unknown,
    ) {}
  },
  WorkerEntrypoint: class {
    constructor(
      readonly ctx: unknown,
      readonly env: unknown,
    ) {}
  },
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function startedEnv(vars: Record<string, string>): Promise<unknown> {
  const w = await world(vars);
  const response = await w.fetch(apiRequest("POST", "/v1/computers", OWNER_KEY));
  expect(response.status).toBe(201);
  const { computer } = await body(response);
  const [start] = w.containers.get(computer.id)!.starts;
  return (start as { env: unknown }).env;
}

describe("the desktop reading switch", () => {
  it("tells a starting computer only when it is exactly true", async () => {
    expect(await startedEnv({ DESKTOP_TREE: "true" })).toMatchObject({ LATERDOG_DESKTOP_TREE: "true" });
    for (const value of [undefined, "", "1", "TRUE", "false"]) {
      expect(await startedEnv(value === undefined ? {} : { DESKTOP_TREE: value }), String(value)).not.toHaveProperty("LATERDOG_DESKTOP_TREE");
    }
  });
});
