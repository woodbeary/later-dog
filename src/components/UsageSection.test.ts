// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppState, Bot, InstanceInfo, TaskUsage } from "@/state/store";
import type { UsageGroup, UsageSummary } from "./UsageHistory";
import type { IncludedUsage } from "../../shared/included-usage";

const fixture = vi.hoisted(() => ({
  state: null as unknown as AppState,
  ledger: new Map<string, UsageSummary>(),
  included: null as IncludedUsage | null,
  api: vi.fn(),
}));

vi.mock("@/state/store", async (original) => {
  const actual = await original<typeof import("@/state/store")>();
  return { ...actual, api: fixture.api, useStore: () => ({ state: fixture.state, dispatch: vi.fn() }) };
});

vi.mock("./CloudTrial", () => ({ CloudTrialRow: () => null, CloudPlanMeterRow: () => null, useCloudTrial: () => ({ status: null }), onPlan: () => false, mayBuyPlan: () => false }));

const { initialState } = await import("@/state/store");
const { setLocale } = await import("@/lib/i18n");
const { usagePeriodRange } = await import("./UsageHistory");
const { UsageSection } = await import("./UsageSection");
const { reloadIncludedUsage } = await import("@/lib/included-usage");

const usage = (patch: Partial<TaskUsage>): TaskUsage => ({ input: 1_000, output: 200, costUsd: null, turns: 1, ...patch });
const dog = (name: string, instanceId: string, spent: TaskUsage, patch: Partial<Bot> = {}): Bot => ({
  id: name.toLowerCase(), threadId: `thread-${name.toLowerCase()}`, name, title: "", description: "",
  notifications: false, color: "green", unread: false,
  modelSelection: { instanceId, model: "fixture-model" },
  tasks: [{ threadId: `thread-${name.toLowerCase()}`, title: "Task", createdAt: 0, usage: spent }],
  messages: [],
  ...patch,
});
const account = (instanceId: string, displayName: string, patch: Partial<InstanceInfo> = {}, snapshot: Partial<InstanceInfo["snapshot"]> = {}): InstanceInfo => ({
  instanceId, driverKind: "claudeAgent", displayName, access: "subscription",
  snapshot: { state: "available", authenticated: true, billing: "subscription", ...snapshot },
  models: { default: "fixture-model", options: [] },
  ...patch,
});
const group = (label: string, turns: number, costUsd: number | null): UsageGroup => ({
  key: `bot:${label.toLowerCase()}`, label, turns, input: turns * 12, output: turns * 5, cachedInput: 0, costUsd, unpriced: 0,
});
const summary = (groups: UsageGroup[]): UsageSummary => {
  const priced = groups.some((each) => each.costUsd !== null);
  const total = groups.reduce((sum, each) => sum + (each.costUsd ?? 0), 0);
  return {
    from: "", to: "", groupBy: "bot", groups,
    total: { ...group("Total", groups.reduce((sum, each) => sum + each.turns, 0), priced ? Math.round(total * 100) / 100 : null), key: "total" },
  };
};

let host: HTMLDivElement;
let root: Root;
const yearAgo = () => usagePeriodRange("year").from;
const text = () => host.textContent?.replace(/\s+/g, " ") ?? "";

async function show(bots: Bot[], instances: InstanceInfo[], ledger: UsageGroup[]) {
  fixture.state = { ...initialState, bots, instances };
  fixture.ledger = new Map([["year", summary(ledger)], ["month", summary(ledger)]]);
  await act(async () => root.render(createElement(UsageSection)));
  await act(async () => { await reloadIncludedUsage(); for (let turn = 0; turn < 10; turn += 1) await Promise.resolve(); });
}

beforeEach(() => {
  setLocale("en");
  fixture.included = null;
  fixture.api.mockReset();
  fixture.api.mockImplementation(async (path: string) => {
    if (path.startsWith("/api/included-usage")) return { usage: fixture.included };
    if (path === "/api/usage/github") return { state: "signedOut" };
    const from = new URL(path, "http://fixture.test").searchParams.get("from");
    return fixture.ledger.get(from === yearAgo() ? "year" : "month");
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

describe("the Usage page", () => {
  it("shows the cost so far, then the history, with no second list of accounts and no budget", async () => {
    await show([dog("Atlas", "claude", usage({ costUsd: 0.3, turns: 2 }))], [account("claude", "Personal")], [group("Atlas", 2, 0.3)]);
    const order = ["data-usage-cost", "data-usage-history", "data-usage-github"].map((marker) => host.innerHTML.indexOf(marker));
    expect(order.every((at) => at >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(host.querySelector("[data-plan-usage]")).toBeNull();
    expect(host.querySelector("[data-usage-account]")).toBeNull();
    expect(text()).not.toMatch(/budget|sell price/i);
  });

  it("shows what later.dog includes today as tiles, the last 30 days as a chart, and a table on request", async () => {
    fixture.included = {
      owner: false, tier: "trial", today: "2026-10-30",
      days: [
        { day: "2026-10-29", used: { transcribe_seconds: 600, voice_chars: 1_200 } },
        { day: "2026-10-30", used: { transcribe_seconds: 90, ai_tokens: 40_000, grok_tokens: 2_000 } },
      ],
      limits: { transcribe_seconds: 1_800, voice_chars: 10_000, ai_tokens: 200_000, grok_tokens: 200_000, completions: 500, decisions: 300 },
    };
    await show([], [account("claude", "Personal")], []);
    const order = ["data-included-usage", "data-usage-cost"].map((marker) => host.innerHTML.indexOf(marker));
    expect(order.every((at) => at >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    const card = host.querySelector<HTMLElement>("[data-included-usage]")!;
    const tiles = () => [...card.querySelectorAll<HTMLButtonElement>('[role="group"][aria-label="Today"] > button')];
    expect(tiles().map((tile) => tile.textContent)).toEqual([
      "Dictation2m95% left",
      "Voice0 characters100% left",
      "Chat40k tokens80% left",
      "Grok (free)2k tokens99% left",
      "Typing suggestions0 suggestions100% left",
      "Auto-review0 checks100% left",
    ]);
    expect(tiles()[0]!.getAttribute("aria-pressed")).toBe("true");
    expect(card.querySelector('[role="group"][aria-label="Last 30 days · Dictation"]')).not.toBeNull();
    expect(card.textContent).toContain("Free · a daily allowance that resets at midnight UTC");

    await act(async () => tiles()[1]!.click());
    await act(async () => card.querySelector<HTMLButtonElement>('button[aria-label="Table"]')!.click());
    expect(card.querySelector("caption")!.textContent).toBe("Last 30 days · Voice");
    expect([...card.querySelectorAll("tbody tr")].map((row) => row.textContent)).toEqual(["Oct 291.2k characters"]);
  });

  it("leaves the free Grok out when this install has no Grok allowance and used none", async () => {
    fixture.included = {
      owner: false, tier: "trial", today: "2026-10-30",
      days: [{ day: "2026-10-30", used: { ai_tokens: 1_000 } }],
      limits: { transcribe_seconds: 1_800, voice_chars: 10_000, ai_tokens: 300_000, grok_tokens: 0, completions: 500, decisions: 300 },
    };
    await show([], [account("claude", "Personal")], []);
    const card = host.querySelector<HTMLElement>("[data-included-usage]")!;
    const labels = [...card.querySelectorAll<HTMLButtonElement>('[role="group"][aria-label="Today"] > button')].map((tile) => tile.textContent);
    expect(labels.some((label) => label?.startsWith("Chat1k tokens"))).toBe(true);
    expect(labels.some((label) => label?.startsWith("Grok"))).toBe(false);
  });

  it("shows an owner's use with no daily limit and no allowance line", async () => {
    fixture.included = { owner: true, tier: "owner", today: "2026-10-30", days: [{ day: "2026-10-30", used: { transcribe_seconds: 28 } }], limits: null };
    await show([], [account("claude", "Personal")], []);
    const card = host.querySelector<HTMLElement>("[data-included-usage]")!;
    expect(card.querySelector('[role="group"][aria-label="Today"] > button')!.textContent).toBe("Dictation28sNo daily limit");
    expect(card.querySelector('[role="meter"]')).toBeNull();
    expect(card.textContent).not.toContain("daily allowance");
  });

  it("leaves the included card out when later.dog's service has no record of this install", async () => {
    await show([], [account("claude", "Personal")], []);
    expect(host.querySelector("[data-included-usage]")).toBeNull();
  });

  it("has no plan row outside the desktop app", async () => {
    await show([], [account("claude", "Personal")], []);
    expect(host.querySelector("[data-plan-row]")).toBeNull();
  });

  it("takes the cost so far from the same record as the history, background work included", async () => {
    await show(
      [dog("Atlas", "claude", usage({ costUsd: 0.02, turns: 2 })), dog("Pesto", "claude", usage({ costUsd: 0.01 }))],
      [account("claude", "Personal")],
      [group("Atlas", 3, 0.03), group("Pesto", 1, 0.01)],
    );
    expect(text()).toContain("Estimated cost so far$0.04");
    expect(text()).toContain("Cost is equivalent — on your subscription, not billed.");
    expect(host.querySelector("[data-usage-history]")!.textContent).toContain("Turns4New tokens68Cost$0.04");
    expect(host.querySelector("[data-usage-dogs]")).toBeNull();
    expect(fixture.api.mock.calls.some(([path]) => String(path).includes(`from=${yearAgo()}&`))).toBe(true);
  });

  it("says when the dogs run on different kinds of billing", async () => {
    await show(
      [dog("Atlas", "claude", usage({ costUsd: 0.3 })), dog("Juniper", "openai", usage({ costUsd: 0.1 }))],
      [account("claude", "Personal"), account("openai", "OpenAI", { access: "api" }, { billing: "metered" })],
      [group("Atlas", 1, 0.3), group("Juniper", 1, 0.1)],
    );
    expect(text()).toContain("Cost is as each provider reports it");
  });

  it("says no price was reported when the turns carry none", async () => {
    await show([dog("Atlas", "claude", usage({}))], [account("claude", "Personal")], [group("Atlas", 1, null)]);
    expect(text()).toContain("Estimated cost so far—No price reported yet");
  });

  it("starts empty", async () => {
    await show([], [account("claude", "Personal")], []);
    expect(text()).toContain("Estimated cost so far—Nothing spent yet");
  });
});

describe("the year the cost so far covers", () => {
  it("is the longest range the history can read", () => {
    const range = usagePeriodRange("year", new Date("2026-10-10T23:30:00Z"));
    expect(range).toEqual({ from: "2025-10-10", to: "2026-10-10" });
    const days = (Date.parse(`${range.to}T23:59:59.999Z`) - Date.parse(`${range.from}T00:00:00Z`)) / 86_400_000;
    expect(days).toBeLessThanOrEqual(366);
  });
});
