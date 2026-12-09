// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlanProvider } from "./PlanUsage";
import type { ChatBackground } from "./ChatBackgroundWork";
import type { BackgroundRow } from "@/lib/background-work";

vi.mock("@/state/store", () => ({ api: vi.fn() }));

const { ChatUsageButton } = await import("./ChatUsageButton");
const { chatContextReading } = await import("@/lib/chat-context");

const account = (weekly: number, fiveHour = 0): PlanProvider => ({
  id: "claude", name: "Claude", driver: "claudeAgent", plan: "max", ok: true, error: null, extra: [],
  weekly: { available: true, usedPercent: weekly, remainingPercent: 100 - weekly, resetsAt: null },
  fiveHour: { available: true, usedPercent: fiveHour, remainingPercent: 100 - fiveHour, resetsAt: null },
});

let host: HTMLDivElement;
let root: Root;
const render = async (provider: PlanProvider, resting?: { until: string }, reading = chatContextReading({ tokens: 10_000, window: 200_000 }), background?: ChatBackground) => {
  await act(async () => root.render(createElement(ChatUsageButton, {
    mark: "M", title: "Usage", reading, threadId: "t", accountName: null, provider, resting, now: 0, background, onOpen: () => {}, onSeeAll: () => {},
  })));
  return host.querySelector("[data-chat-usage]");
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("the composer's usage ring", () => {
  it("stays hidden while the account is under 75 %", async () => {
    expect(await render(account(74, 60))).toBeNull();
  });

  it("shows from 75 % of either window", async () => {
    expect(await render(account(75))).not.toBeNull();
    expect(await render(account(10, 80))).not.toBeNull();
  });

  it("shows while the account rests or the chat's context is nearly full", async () => {
    expect(await render(account(10), { until: "2026-11-17T15:00:00Z" })).not.toBeNull();
    expect(await render(account(10), undefined, chatContextReading({ tokens: 160_000, window: 200_000 }))).not.toBeNull();
  });

  it("shows while background work goes on and lists it with open and stop", async () => {
    const rows: BackgroundRow[] = [
      { id: "job:j1", kind: "job", title: "Fix login", status: "running", at: 0, open: { to: "job", jobId: "j1" }, stop: { kind: "job", jobId: "j1" } },
      { id: "teammate:fido:", kind: "teammate", title: "Fido", status: "needsYou", at: 0, open: { to: "dog", botId: "fido" } },
      { id: "task:t2", kind: "task", title: "Old task", status: "finished", at: 0, open: { to: "task", botId: "rex", threadId: "t2" } },
    ];
    const open = vi.fn();
    const stop = vi.fn(async () => {});
    const button = await render(account(10), undefined, undefined, { rows, now: 0, going: 2, open, stop });
    expect(button).not.toBeNull();
    expect(button?.getAttribute("data-chat-background-going")).toBe("2");
    await act(async () => (button as HTMLButtonElement).click());
    const section = host.querySelector("[data-chat-background]");
    expect(section?.textContent).toContain("Background work");
    expect([...host.querySelectorAll("[data-background-row]")].map((row) => row.getAttribute("data-status"))).toEqual(["running", "needsYou", "finished"]);
    expect(host.querySelectorAll("[data-background-stop]")).toHaveLength(1);
    await act(async () => (host.querySelector("[data-background-stop]") as HTMLButtonElement).click());
    expect(stop).toHaveBeenCalledWith(rows[0]);
    await act(async () => (host.querySelector("[data-background-row=teammate] button") as HTMLButtonElement).click());
    expect(open).toHaveBeenCalledWith(rows[1]);
  });

  it("says an account whose sign-in stopped working needs signing in, and signs in from the card", async () => {
    const onSignIn = vi.fn();
    await act(async () => root.render(createElement(ChatUsageButton, {
      mark: "M", title: "Needs signing in", reading: null, threadId: "t", accountName: "Work", provider: undefined,
      resting: { until: "1970-01-01T06:00:00Z", why: "signedOut" }, now: 0, onOpen: () => {}, onSeeAll: () => {}, onSignIn,
    })));
    await act(async () => host.querySelector<HTMLButtonElement>("[data-chat-usage]")!.click());
    const card = host.querySelector("[data-chat-usage-account]")!;
    expect(card.textContent).toBe("WorkNeeds signing inSign in");
    expect(card.querySelector("[data-sleeping-dog]")).toBeNull();
    expect(card.querySelector("[data-recharge]")).toBeNull();
    await act(async () => card.querySelector<HTMLButtonElement>("[data-chat-usage-sign-in]")!.click());
    expect(onSignIn).toHaveBeenCalledOnce();
    const panel = host.querySelector("[data-chat-usage-panel]");
    expect(panel === null || panel.getAttribute("aria-hidden") === "true").toBe(true);
  });

  it("stays hidden when the only background work has finished", async () => {
    const rows: BackgroundRow[] = [{ id: "task:t2", kind: "task", title: "Old task", status: "finished", at: 0 }];
    expect(await render(account(10), undefined, undefined, { rows, now: 0, going: 0, open: () => {}, stop: async () => {} })).toBeNull();
  });
});
