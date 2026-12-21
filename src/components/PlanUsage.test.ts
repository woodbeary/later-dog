import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/state/store", () => ({ api: vi.fn() }));
import { AccountUsage, creditsLine, keepLastGood, resetDistance, usageLines, type PlanProvider } from "./PlanUsage";

const HOUR = 60 * 60 * 1000;
const NOW = Date.parse("2026-10-08T12:00:00Z");
const provider = (overrides: Partial<PlanProvider> = {}): PlanProvider => ({
  id: "fixture", name: "Fixture provider", driver: "claude", plan: "Pro", ok: true, error: null,
  fiveHour: { available: true, remainingPercent: 68, usedPercent: 32, resetsAt: new Date(NOW + 2 * HOUR + 10 * 60_000).toISOString() },
  weekly: { available: true, remainingPercent: 30, usedPercent: 70, resetsAt: new Date(NOW + 3 * 24 * HOUR + 4 * HOUR).toISOString() },
  extra: [], models: [],
  ...overrides,
});

describe("reset distance", () => {
  it("counts down in days, hours and minutes through the catalog", () => {
    const now = Date.parse("2026-10-08T12:00:00Z");
    const at = (ms: number) => new Date(now + ms).toISOString();
    expect(resetDistance(at(30_000), now)).toBe("less than a minute");
    expect(resetDistance(at(25 * 60_000), now)).toBe("25m");
    expect(resetDistance(at(2 * HOUR + 10 * 60_000), now)).toBe("2h 10m");
    expect(resetDistance(at(3 * HOUR), now)).toBe("3h");
    expect(resetDistance(at(3 * 24 * HOUR + 4 * HOUR), now)).toBe("3d 4h");
    expect(resetDistance(at(2 * 24 * HOUR), now)).toBe("2d");
    expect(resetDistance(at(-1), now)).toBeNull();
    expect(resetDistance(null, now)).toBeNull();
  });
});

describe("Account usage presentation", () => {
  it("shows paid credits with an exhausted included allowance and without reported plan windows", () => {
    const funded = provider({ driver: "codex", credits: { unlimited: false, balance: "49383.7272235000" }, weekly: { available: true, usedPercent: 100, remainingPercent: 0, resetsAt: null } });
    const html = renderToStaticMarkup(createElement(AccountUsage, { provider: funded, now: NOW }));
    expect(html).toContain("49,383.73 credits remaining");
    expect(html).toContain("Weekly · 0% left");
    expect(usageLines(funded, NOW)).toContain("49,383.73 credits remaining");
    const unknown = { available: false, usedPercent: null, remainingPercent: null, resetsAt: null };
    const creditsOnly = renderToStaticMarkup(createElement(AccountUsage, { provider: { ...funded, fiveHour: unknown, weekly: unknown }, now: NOW }));
    expect(creditsOnly).toContain("49,383.73 credits remaining");
    expect(creditsOnly).not.toContain('role="meter"');
    expect(creditsLine(provider({ credits: { unlimited: true, balance: null } }))).toBe("Unlimited credits");
    expect(creditsLine(provider({ credits: { unlimited: false, balance: "0" } }))).toBeNull();
    expect(creditsLine(provider({ credits: { unlimited: false, balance: "unknown" } }))).toBeNull();
    expect(creditsLine(provider({ credits: { unlimited: false, balance: "37.50", currency: "USD" } }))).toBe("$37.50 of extra usage left");
    expect(creditsLine(provider({ credits: { unlimited: true, balance: null, currency: "USD" } }))).toBe("Extra usage on");
    expect(creditsLine(provider({ credits: { unlimited: false, balance: null, currency: "USD" } }))).toBe("Extra usage on");
    expect(creditsLine(provider({ credits: { unlimited: false, balance: "0", currency: "USD" } }))).toBeNull();
  });

  it.each([
    ["zero", { unlimited: false, balance: "0" }, null],
    ["negative", { unlimited: false, balance: "-3" }, null],
    ["no", undefined, null],
    ["unknown", { unlimited: false, balance: null }, null],
    ["positive", { unlimited: false, balance: "12.5" }, "12.5 credits remaining"],
    ["unlimited", { unlimited: true, balance: null }, "Unlimited credits"],
  ] as const)("shows the bar and the resting state unless %s credits are spendable", (_, credits, line) => {
    const now = NOW;
    const usedUp = provider({ driver: "codex", weekly: { available: true, usedPercent: 100, remainingPercent: 0, resetsAt: new Date(now + 72 * HOUR).toISOString() }, ...(credits ? { credits: { ...credits } } : {}) });
    expect(creditsLine(usedUp)).toBe(line);
    const html = renderToStaticMarkup(createElement(AccountUsage, { provider: usedUp, now }));
    expect(html.includes("data-credit-balance")).toBe(line !== null);
    expect(html).not.toContain("0 credits remaining");
    expect(html).toContain('role="meter"');
    const resting = renderToStaticMarkup(createElement(AccountUsage, { provider: usedUp, now, resting: { since: new Date(now - HOUR).toISOString(), until: new Date(now + HOUR).toISOString() } }));
    expect(resting).toContain("data-rest-charge");
    expect(resting.includes("data-credit-balance")).toBe(line !== null);
  });

  it("shows each window as a bar that fills as it is used, warming as it runs low, with what is left and its reset", () => {
    const html = renderToStaticMarkup(createElement(AccountUsage, { provider: provider(), now: NOW }));
    expect(html.match(/role="meter"/g)).toHaveLength(2);
    expect(html).toContain('aria-valuenow="68"');
    expect(html).toContain('aria-valuenow="30"');
    expect(html).toContain("5-hour · 68% left · resets in 2h 10m");
    expect(html).toContain("Weekly · 30% left · resets in 3d 4h");
    expect(html).not.toContain("% used");
    expect(html).toContain("bg-success");
    expect(html).toContain("bg-caution");
    expect(html).not.toContain("bg-danger");
  });

  it("turns the bar to danger when less than a tenth is left, and leaves out a window that is not reported", () => {
    const hot = provider({ fiveHour: { available: true, remainingPercent: 5, usedPercent: 95, resetsAt: null }, weekly: { available: false, remainingPercent: null, usedPercent: null, resetsAt: null } });
    const html = renderToStaticMarkup(createElement(AccountUsage, { provider: hot, now: NOW }));
    expect(html).toContain("bg-danger");
    expect(html).toContain("5-hour · 5% left");
    expect(html).not.toContain("Weekly");
  });

  it("puts a resting account to sleep with a line that recharges until it is back, and shows nothing when there is nothing real to report", () => {
    const now = NOW;
    const rest = { since: new Date(now - HOUR).toISOString(), until: new Date(now + HOUR).toISOString() };
    const resting = renderToStaticMarkup(createElement(AccountUsage, { provider: provider(), now, resting: rest }));
    expect(resting).toContain("Recharging");
    expect(resting.replace(/<[^>]*>/g, "")).toMatch(/Back at [^·]*\d{1,2}:\d{2}[^·]* · in 1hCheck for a limit reset on claude\.ai$/);
    expect(resting).toContain('data-sleeping-dog=""');
    expect(resting).toContain('data-recharge="50"');
    expect(resting).toContain('aria-valuetext="50% recharged"');
    expect(resting).not.toContain('role="meter"');
    const rough = renderToStaticMarkup(createElement(AccountUsage, { provider: provider(), now, resting: { until: rest.until, estimated: true } }));
    expect(rough).toContain("Recharging");
    expect(rough).not.toContain("Back around");
    expect(rough).not.toContain(" · in ");
    expect(rough).toContain('data-recharge="unknown"');
    const over = renderToStaticMarkup(createElement(AccountUsage, { provider: provider(), now, resting: { ...rest, until: new Date(now - 1).toISOString() } }));
    expect(over).not.toContain("Recharging");
    expect(over).toContain('role="meter"');
    const none = renderToStaticMarkup(createElement(AccountUsage, { provider: undefined, now: NOW }));
    expect(none).toBe("");
    const failed = renderToStaticMarkup(createElement(AccountUsage, { provider: provider({ ok: false, error: "Could not reach Claude" }), now: NOW }));
    expect(failed).toBe("");
  });

  it("never tells a signed-in account to sign in again, and never names Codex", () => {
    for (const error of ["Sign in again in Claude", "Sign in again in Codex", "Could not reach Codex", "Codex returned an unexpected usage response"]) {
      const html = renderToStaticMarkup(createElement(AccountUsage, { provider: provider({ ok: false, error }), now: NOW }));
      expect(html).toBe("");
    }
  });
});

describe("Keeping the last good reading", () => {
  it("keeps an account's last reading through a failed check for ten minutes", () => {
    const now = Date.parse("2026-10-09T12:00:00Z");
    const good = provider({ id: "work" });
    const failed = provider({ id: "work", ok: false, error: "Could not reach Claude." });
    const fresh = keepLastGood({ fetchedAt: "", providers: [failed] }, new Map([["work", { provider: good, at: now - 9 * 60_000 }]]), now);
    expect(fresh.providers[0]).toBe(good);
    const stale = keepLastGood({ fetchedAt: "", providers: [failed] }, new Map([["work", { provider: good, at: now - 11 * 60_000 }]]), now);
    expect(stale.providers[0]).toBe(failed);
  });

  it("always shows a new good reading", () => {
    const now = Date.parse("2026-10-09T12:00:00Z");
    const next = provider({ id: "work", fiveHour: { available: true, remainingPercent: 10, usedPercent: 90, resetsAt: null } });
    const merged = keepLastGood({ fetchedAt: "", providers: [next] }, new Map([["work", { provider: provider({ id: "work" }), at: now }]]), now);
    expect(merged.providers[0]).toBe(next);
  });
});
