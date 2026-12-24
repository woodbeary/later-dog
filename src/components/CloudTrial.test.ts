// @vitest-environment happy-dom
import { createElement, type ReactElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TrialStatus } from "./CloudTrial";

const fixture = vi.hoisted(() => ({
  serve: (_method: string): unknown => ({ state: "none" }),
  calls: [] as string[],
  confirm: true,
  open: vi.fn(async (_url: string) => {}),
}));
vi.mock("@/state/store", () => ({
  api: async (path: string, init?: { method?: string }) => {
    if (path !== "/api/computers/trial" && path !== "/api/computers/plan") throw new Error(`unexpected ${path}`);
    const method = init?.method ?? "GET";
    fixture.calls.push(path === "/api/computers/plan" ? `PLAN ${method}` : method);
    const answer = fixture.serve(path === "/api/computers/plan" ? `PLAN ${method}` : method);
    if (answer instanceof Error) throw answer;
    return answer;
  },
}));
vi.mock("@/lib/app-links", () => ({ openExternalLink: fixture.open }));

const { CloudTrialRow, trialSubtitle, useCloudTrial } = await import("./CloudTrial");
const Row = () => createElement(CloudTrialRow, { trial: useCloudTrial() });

const PAGE = `https://trial.example.test/trial?claim=${"a".repeat(64)}`;
const offered: TrialStatus = { state: "offered", minutes: 30, days: 7 };
const pending: TrialStatus = { state: "pending", url: PAGE };
const active = (minutesLeft: number): TrialStatus => ({ state: "active", minutes: 30, minutesLeft, expiresAt: "2026-10-17T12:00:00.000Z" });

let root: Root | null = null;
const flush = async () => {
  for (let i = 0; i < 20; i++) await vi.advanceTimersByTimeAsync(0);
};
const mount = async (element: ReactElement = createElement(Row)) => {
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  flushSync(() => root!.render(element));
  await flush();
};
const text = () => document.body.textContent ?? "";
const button = (label: string) => [...document.querySelectorAll("button")].find((candidate) => candidate.textContent === label) ?? null;
const click = async (label: string) => {
  flushSync(() => button(label)!.click());
  await flush();
};
const gets = () => fixture.calls.filter((method) => method === "GET").length;
const meter = (id: string) => document.querySelector(`[data-plan-meter="${id}"]`);
const left = (id: string) => meter(id)?.querySelector("[role=meter]")?.getAttribute("aria-valuenow");
const paid = (over: Record<string, unknown> = {}) => ({
  state: "active", minutes: 1000, minutesLeft: 750, expiresAt: "2026-11-20T12:00:00.000Z",
  plan: { status: "active", periodEnd: "2026-11-17T12:00:00.000Z" }, ...over,
}) as TrialStatus;
const wait = async (ms: number) => {
  await vi.advanceTimersByTimeAsync(ms);
  await flush();
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  vi.setSystemTime(new Date("2026-10-10T12:00:00.000Z"));
  fixture.serve = () => ({ state: "none" });
  fixture.calls = [];
  fixture.confirm = true;
  fixture.open.mockClear();
  vi.stubGlobal("confirm", () => fixture.confirm);
});
afterEach(() => {
  root?.unmount();
  root = null;
  document.body.innerHTML = "";
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("the free trial row", () => {
  it("stays out of the way when there is no trial to offer", async () => {
    await mount();
    expect(text()).toBe("");
    await wait(60_000);
    expect(fixture.calls).toEqual(["GET"]);
  });

  it("starts a trial, opens the check in the browser, and can open it again or cancel it", async () => {
    let started = false;
    fixture.serve = (method) => {
      if (method === "POST") started = true;
      if (method === "DELETE") started = false;
      return started ? pending : offered;
    };
    await mount();
    expect(text()).toBe("Free trial30 free minutes on a cloud computer, to use within 7 daysStart free trial");

    await click("Start free trial");
    expect(fixture.calls).toEqual(["GET", "POST"]);
    expect(fixture.open).toHaveBeenCalledExactlyOnceWith(PAGE);
    expect(text()).toContain("Finish the quick check in your browser to start");

    await click("Open");
    expect(fixture.open).toHaveBeenCalledTimes(2);
    expect(fixture.open).toHaveBeenLastCalledWith(PAGE);

    await click("Cancel");
    expect(fixture.calls).toEqual(["GET", "POST", "DELETE"]);
    expect(button("Start free trial")).not.toBeNull();
    await wait(60_000);
    expect(fixture.calls).toEqual(["GET", "POST", "DELETE"]);
  });

  it("checks every few seconds while the browser check is pending, then every half minute", async () => {
    let answer: TrialStatus | Error = pending;
    fixture.serve = () => answer;
    await mount();
    await wait(2_999);
    expect(gets()).toBe(1);
    answer = new Error("The later.dog cloud computers service could not be reached");
    await wait(1);
    expect(gets()).toBe(2);
    expect(document.querySelector("[role=alert]")).toBeNull();
    expect(text()).toContain("Finish the quick check in your browser to start");

    answer = active(12);
    await wait(3_000);
    expect(gets()).toBe(3);
    expect(text()).toBe("Free trial12 minutes leftEnd trial");

    answer = active(1);
    await wait(29_999);
    expect(gets()).toBe(3);
    await wait(1);
    expect(gets()).toBe(4);
    expect(text()).toContain("1 minute left");
  });

  it("ends a trial only once the person agrees, then says it has ended", async () => {
    let ended = false;
    fixture.serve = (method) => {
      if (method === "DELETE") ended = true;
      return ended ? { state: "ended" } : { state: "used_up", minutes: 30, expiresAt: "2026-10-17T12:00:00.000Z" };
    };
    await mount();
    expect(text()).toBe("Free trialAll 30 free minutes are usedEnd trial");

    fixture.confirm = false;
    await click("End trial");
    expect(fixture.calls).toEqual(["GET"]);

    fixture.confirm = true;
    await click("End trial");
    expect(fixture.calls).toEqual(["GET", "DELETE"]);
    expect(text()).toBe("Your free trial has ended.");
    expect(document.querySelectorAll("button")).toHaveLength(0);
  });

  it("shows a refusal in the service's own words and leaves the offer to try again", async () => {
    fixture.serve = (method) => method === "POST" ? new Error("Cloud computers are already set up here") : offered;
    await mount();
    await click("Start free trial");
    expect(document.querySelector("[role=alert]")?.textContent).toBe("Cloud computers are already set up here");
    expect(fixture.open).not.toHaveBeenCalled();
    expect(button("Start free trial")!.disabled).toBe(false);
  });

  it("says why it can't show the trial when the first check fails", async () => {
    fixture.serve = () => new Error("The later.dog cloud computers service could not be reached");
    await mount();
    expect(text()).toBe("The later.dog cloud computers service could not be reached");
  });

  it("stops checking once Settings closes", async () => {
    fixture.serve = () => pending;
    await mount();
    root!.unmount();
    root = null;
    await wait(60_000);
    expect(fixture.calls).toEqual(["GET"]);
  });

  it("reads each state in a few words", () => {
    expect(trialSubtitle(offered)).toBe("30 free minutes on a cloud computer, to use within 7 days");
    expect(trialSubtitle(active(0))).toBe("0 minutes left");
    expect(trialSubtitle(active(1))).toBe("1 minute left");
    expect(trialSubtitle({ state: "none" })).toBe("");
    expect(trialSubtitle({ state: "ended" })).toBe("");
  });

  it("offers the $10/month plan right away whenever planOffered is true, and polls until checkout finishes", async () => {
    let paid = false;
    fixture.serve = (method) => {
      if (method === "PLAN POST") return { state: "checkout", url: "https://square.link/u/checkout" };
      return paid
        ? { state: "active", minutes: 2400, minutesLeft: 2400, expiresAt: "2026-11-17T12:00:00.000Z", planOffered: true, plan: { status: "active", periodEnd: "2026-11-17T12:00:00.000Z" } }
        : { state: "active", minutes: 30, minutesLeft: 25, expiresAt: "2026-10-17T12:00:00.000Z", planOffered: true };
    };
    await mount();
    expect(button("Keep going for $10/month")).not.toBeNull();
    await click("Keep going for $10/month");
    expect(fixture.open).toHaveBeenCalledExactlyOnceWith("https://square.link/u/checkout");
    expect(text()).toContain("Finish checking out in your browser");

    paid = true;
    await wait(4_000);
    expect(text()).toContain("40 hours left this month");
    expect(button("Cancel plan")).not.toBeNull();
  });

  it("offers the $10/month plan alongside Start free trial before any trial has started", async () => {
    fixture.serve = () => ({ ...offered, planOffered: true });
    await mount();
    expect(button("Start free trial")).not.toBeNull();
    expect(button("Keep going for $10/month")).not.toBeNull();
  });
});

describe("the computer time meter", () => {
  it("shows what is left of the server's own minutes and when the plan renews", async () => {
    fixture.serve = () => paid();
    await mount();
    expect(left("time")).toBe("75");
    expect(meter("time")?.textContent).toBe("Computer time75% leftRenews Nov 17");
    expect(meter("time")?.querySelector("[role=meter]")?.getAttribute("aria-label")).toBe("Computer time");
    expect(text()).toContain("12 hours left this month");
  });

  it("reads as fully used when the minutes are used up", async () => {
    fixture.serve = () => ({ state: "used_up", minutes: 1000, expiresAt: "2026-11-20T12:00:00.000Z", plan: { status: "active", periodEnd: "2026-11-17T12:00:00.000Z" } });
    await mount();
    expect(left("time")).toBe("0");
    expect(meter("time")?.textContent).toContain("Renews Nov 17");
  });

  it("never reads as empty while a minute is left", async () => {
    fixture.serve = () => paid({ minutesLeft: 1 });
    await mount();
    expect(left("time")).toBe("1");
  });

  it("says until when a cancelled plan works instead of when it renews", async () => {
    fixture.serve = () => paid({ plan: { status: "canceled", periodEnd: "2026-11-17T12:00:00.000Z" } });
    await mount();
    expect(left("time")).toBe("75");
    expect(text()).toContain("Cancelled. Works until Nov 17");
    expect(text()).not.toContain("Renews");
  });

  it("leaves the renewal line out when the server names no date", async () => {
    fixture.serve = () => paid({ plan: { status: "active" } });
    await mount();
    expect(left("time")).toBe("75");
    expect(text()).not.toContain("Renews");
  });

  it("names no renewal once the date the server holds has passed", async () => {
    fixture.serve = () => paid({ plan: { status: "active", periodEnd: "2026-10-09T12:00:00.000Z" } });
    await mount();
    expect(left("time")).toBe("75");
    expect(text()).not.toContain("Renews");
  });

  it("has no meter for a trial with no plan", async () => {
    fixture.serve = () => ({ ...active(12), planOffered: true });
    await mount();
    expect(document.querySelector("[role=meter]")).toBeNull();
  });

  it("has no week or storage meter until the server sends them", async () => {
    fixture.serve = () => paid();
    await mount();
    expect(meter("week")).toBeNull();
    expect(meter("storage")).toBeNull();
    expect(document.querySelectorAll("[role=meter]")).toHaveLength(1);
  });

  it("draws the week and storage limits the server sends", async () => {
    vi.setSystemTime(new Date("2026-11-01T12:00:00.000Z"));
    fixture.serve = () => paid({ week: { used: 30, limit: 120, resetsAt: "2026-11-04T12:00:00.000Z" }, storage: { used: 9, limit: 10 } });
    await mount();
    expect(left("week")).toBe("75");
    expect(meter("week")?.textContent).toBe("This week75% leftresets in 3d");
    expect(left("storage")).toBe("10");
    expect(meter("storage")?.textContent).toBe("Storage10% left");
  });

  it("skips a limit of nothing and a reset time that has passed", async () => {
    vi.setSystemTime(new Date("2026-11-01T12:00:00.000Z"));
    fixture.serve = () => paid({ week: { used: 30, limit: 120, resetsAt: "2026-10-01T12:00:00.000Z" }, storage: { used: 0, limit: 0 } });
    await mount();
    expect(meter("week")?.textContent).toBe("This week75% left");
    expect(meter("storage")).toBeNull();
  });
});
