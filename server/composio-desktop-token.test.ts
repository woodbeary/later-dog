import { afterEach, expect, it } from "vitest";

process.env.LATERDOG_COMPOSIO_BROKER_TOKEN = "d".repeat(64);
const { connectionMode } = await import("./composio.ts");

afterEach(() => {
  delete process.env.LATERDOG_COMPOSIO_BROKER_URL;
});

it("keeps the desktop's broker token after the server removes launcher secrets from its environment", () => {
  delete process.env.LATERDOG_COMPOSIO_BROKER_TOKEN;
  process.env.LATERDOG_COMPOSIO_BROKER_URL = "http://127.0.0.1:3210/";
  expect(connectionMode({})).toBe("managed");
});
