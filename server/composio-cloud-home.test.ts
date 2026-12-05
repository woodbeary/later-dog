import { afterEach, expect, it, vi } from "vitest";

vi.mock("./cloud-secrets-boot.ts", () => ({ BOOT_CLOUD_SECRETS: { LATERDOG_COMPOSIO_BROKER_TOKEN: "b".repeat(64) } }));

const { connectionMode } = await import("./composio.ts");

afterEach(() => {
  delete process.env.LATERDOG_COMPOSIO_BROKER_URL;
  delete process.env.LATERDOG_COMPOSIO_BROKER_TOKEN;
});

it("runs a Cloud home in managed mode from the broker token its launcher handed over through the secrets pipe", () => {
  delete process.env.LATERDOG_COMPOSIO_BROKER_TOKEN;
  expect(connectionMode({})).toBe("unavailable");
  process.env.LATERDOG_COMPOSIO_BROKER_URL = "https://laterdog-composio.example.test";
  expect(connectionMode({})).toBe("managed");
  expect(process.env.LATERDOG_COMPOSIO_BROKER_TOKEN).toBeUndefined();
});
