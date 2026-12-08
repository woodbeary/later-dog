import { afterEach, describe, expect, it, vi } from "vitest";
import { installComposioHome, type ComposioRoute } from "../src/composio.ts";

const ROUTE: ComposioRoute = { brokerUrl: "https://broker.invalid", token: "token", tokenHash: "token-hash" };

afterEach(() => {
  vi.useRealTimers();
});

describe("installing a home's connected-apps route", () => {
  it("gives up when the connected-apps service does not answer in time", async () => {
    vi.useFakeTimers();
    const install = vi.fn(() => new Promise<{ installationId: string }>(() => {}));
    const installing = installComposioHome({ install }, "account-a", ROUTE, 1_000);
    const refused = expect(installing).rejects.toThrow("the connected-apps service did not answer");
    await vi.advanceTimersByTimeAsync(999);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await refused;
    expect(install).toHaveBeenCalledWith("account-a", "token-hash");
  });

  it("leaves no timer behind once the service answers or refuses", async () => {
    vi.useFakeTimers();
    await installComposioHome({ install: async () => ({ installationId: "installed" }) }, "account-a", ROUTE, 1_000);
    expect(vi.getTimerCount()).toBe(0);
    await expect(installComposioHome({ install: async () => { throw new Error("refused"); } }, "account-a", ROUTE, 1_000)).rejects.toThrow("refused");
    expect(vi.getTimerCount()).toBe(0);
  });
});
