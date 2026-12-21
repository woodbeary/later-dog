// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import type { PlanProvider } from "./PlanUsage";

const api = vi.hoisted(() => vi.fn());
vi.mock("@/state/store", () => ({ api }));

const { CLAUDE_RESET_URL, LimitReset } = await import("./LimitReset");

const closed = { available: false, remainingPercent: null, usedPercent: null, resetsAt: null };
const provider = (driver: "claude" | "codex", resets?: number): PlanProvider => ({
  id: driver, name: driver, driver, plan: null, ok: true, error: null,
  fiveHour: closed, weekly: closed, extra: [], models: [], ...(resets === undefined ? {} : { resets: { available: resets } }),
});

let host: HTMLDivElement;
let root: Root;
const onRedeemed = vi.fn();
const render = async (value: PlanProvider | undefined) => {
  await act(async () => root.render(createElement(LimitReset, { provider: value, onRedeemed })));
};
const settle = () => act(async () => { for (let turn = 0; turn < 10; turn += 1) await Promise.resolve(); });
const button = (label: string) => [...host.querySelectorAll("button")].find((element) => element.textContent === label);
const click = async (element: Element | null | undefined) => {
  expect(element).toBeTruthy();
  await act(async () => (element as HTMLElement).click());
  await settle();
};
const sent = () => api.mock.calls.map(([path, options]) => ({ path, ...JSON.parse((options as { body: string }).body) as { instanceId: string; attemptId: string } }));

beforeEach(() => {
  setLocale("en");
  api.mockReset();
  onRedeemed.mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

describe("using a limit reset from later.dog", () => {
  it("shows nothing for a Codex account without a reset", async () => {
    for (const value of [undefined, provider("codex"), provider("codex", 0)]) {
      await render(value);
      expect(host.textContent).toBe("");
    }
  });

  it("asks before it uses a Codex reset, then says what happened", async () => {
    api.mockResolvedValueOnce({ outcome: "reset" });
    await render(provider("codex", 2));
    expect(host.textContent).toContain("2 available");
    await click(button("Use a limit reset"));
    await click(button("Cancel"));
    expect(api).not.toHaveBeenCalled();
    await click(button("Use a limit reset"));
    expect(host.textContent).toContain("Use 1 reset now?");
    await click(button("Use reset"));
    expect(sent()).toEqual([{ path: "/api/plan-usage/reset", instanceId: "codex", attemptId: expect.stringMatching(/^[\w-]{8,64}$/) }]);
    expect(host.querySelector('[role="status"]')?.textContent).toBe("Limits refilled.");
    expect(onRedeemed).toHaveBeenCalledTimes(1);
    await click(button("Use a limit reset"));
    expect(host.querySelector('[role="status"]')).toBeNull();
  });

  it("tries the same attempt again after a failure, so one reset is never used twice", async () => {
    api.mockRejectedValueOnce(new Error("Codex did not answer. Check your usage before trying again."));
    api.mockResolvedValueOnce({ outcome: "alreadyRedeemed" });
    await render(provider("codex", 1));
    await click(button("Use a limit reset"));
    await click(button("Use reset"));
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Codex did not answer. Check your usage before trying again.");
    expect(onRedeemed).toHaveBeenCalledTimes(1);
    await click(button("Use reset"));
    const [first, second] = sent();
    expect(second?.attemptId).toBe(first?.attemptId);
    expect(host.querySelector('[role="status"]')?.textContent).toBe("That reset was already used.");
  });

  it("sends Claude to its own usage page and reads usage again on the way back", async () => {
    await render(provider("claude"));
    const link = host.querySelector("a")!;
    expect(link.getAttribute("href")).toBe(CLAUDE_RESET_URL);
    expect(link.textContent).toContain("Check for a limit reset on claude.ai");
    link.addEventListener("click", (event) => event.preventDefault());
    await click(link);
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(onRedeemed).toHaveBeenCalledTimes(1);
    expect(api).not.toHaveBeenCalled();
  });
});
