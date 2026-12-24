// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudAccountState } from "../../electron/cloud-account.mjs";
import { setLocale } from "@/lib/i18n";

const fixture = vi.hoisted(() => ({ cloudHome: false, trial: { state: "none" } as unknown, asked: 0 }));
vi.mock("@/state/store", async (original) => ({
  ...await original<typeof import("@/state/store")>(),
  useStore: () => ({ state: { config: { cloudHome: fixture.cloudHome } }, dispatch: vi.fn() }),
  api: async (path: string) => {
    if (path !== "/api/computers/trial") throw new Error(`unexpected ${path}`);
    fixture.asked += 1;
    if (fixture.trial instanceof Error) throw fixture.trial;
    return fixture.trial;
  },
}));

const { PlanBilling } = await import("./PlanBilling");

const account = { id: "user-1", email: "jo@example.test" };
const paid: CloudAccountState = { status: "connected", account, entitlement: { plan: "pro", tier: "personal", status: "active", expiresAt: 1_900_000_000_000, version: 1 }, machine: { status: "ready", origin: "https://h1-home.later.dog" } };

let host: HTMLDivElement;
let root: Root;
const text = () => host.textContent ?? "";
const button = (label: string) => [...host.querySelectorAll("button")].find((candidate) => candidate.textContent === label);

async function show(laterdog: Record<string, unknown>) {
  (window as unknown as { laterdog?: unknown }).laterdog = laterdog;
  await act(async () => { root.render(createElement(PlanBilling)); });
  await act(async () => { for (let turn = 0; turn < 5; turn += 1) await Promise.resolve(); });
}

function thisMac(state: CloudAccountState) {
  return { state: vi.fn(async () => state), onState: vi.fn(() => () => {}), openDashboard: vi.fn(async () => state) };
}

beforeEach(() => {
  setLocale("en");
  fixture.cloudHome = false;
  fixture.trial = { state: "none" };
  fixture.asked = 0;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  delete (window as unknown as { laterdog?: unknown }).laterdog;
});

describe("Usage & Billing, the plan row", () => {
  it("names the plan, says billing is on later.dog, and Manage opens it in the browser from this Mac's window", async () => {
    const cloudAccount = thisMac(paid);
    await show({ cloudAccount });
    const row = host.querySelector("[data-plan-row]");
    expect(row?.getAttribute("data-plan-row")).toBe("paid");
    expect(row?.textContent).toContain("later.dog Cloud");
    expect(row?.textContent).toContain("Billing is on later.dog. Manage opens it in your browser.");
    await act(async () => { button("Manage")!.click(); });
    expect(cloudAccount.openDashboard).toHaveBeenCalledOnce();
  });

  it("shows the same row in the Cloud's window, where Manage goes through the app", async () => {
    fixture.cloudHome = true;
    const cloudPlan = { state: vi.fn(async () => ({ status: "attention" as const, tier: "personal", email: "jo@example.test" })), manage: vi.fn(async () => {}), signOut: vi.fn() };
    await show({ cloudPlan });
    expect(host.querySelector("[data-plan-row]")?.getAttribute("data-plan-row")).toBe("inactive");
    expect(text()).toContain("Your later.dog Cloud plan isn't active right now.");
    expect(text()).toContain("Billing is on later.dog. Manage opens it in your browser.");
    await act(async () => { button("Manage")!.click(); });
    expect(cloudPlan.manage).toHaveBeenCalledOnce();
    expect(cloudPlan.signOut).not.toHaveBeenCalled();
    expect(host.querySelector("[data-cloud-trial]"), "a home's key is not a trial to end or buy").toBeNull();
  });

  it("never reads as a paid plan when the Cloud's window knows of no plan", async () => {
    fixture.cloudHome = true;
    await show({ cloudPlan: { state: vi.fn(async () => ({ status: "none" as const, email: "jo@example.test" })), manage: vi.fn(async () => {}), signOut: vi.fn() } });
    const row = host.querySelector("[data-plan-row]");
    expect(row?.getAttribute("data-plan-row")).toBe("inactive");
    expect(row?.textContent).toContain("Your later.dog Cloud plan isn't active right now.");
    expect(row?.textContent).not.toMatch(/later\.dog Cloud(?! plan)/);
  });

  it("says so when Manage can't open the page", async () => {
    const cloudPlan = { state: vi.fn(async () => ({ status: "paid" as const })), manage: vi.fn(async () => { throw new Error("Choose Manage"); }), signOut: vi.fn() };
    await show({ cloudPlan });
    await act(async () => { button("Manage")!.click(); });
    await act(async () => { await Promise.resolve(); });
    expect(host.querySelector("[role=alert]")?.textContent).toBe("That didn't work. Check your connection and try again.");
  });

  it("has no plan row when signed out or in a plain browser, and keeps the Mac's free trial row here", async () => {
    fixture.trial = offered;
    await show({ cloudAccount: thisMac({ status: "signed-out" }) });
    expect(host.querySelector("[data-plan-row]")).toBeNull();
    expect(host.querySelector("[data-cloud-trial]")).not.toBeNull();
    await show({});
    expect(host.querySelector("[data-plan-row]")).toBeNull();
    expect(host.querySelector("[data-cloud-trial]")).not.toBeNull();
  });
});

const offered = { state: "offered", minutes: 30, days: 7, planOffered: true };
const computersPlan = { state: "active", minutes: 1000, minutesLeft: 400, expiresAt: "2026-11-20T12:00:00.000Z", plan: { status: "active", periodEnd: "2026-11-17T12:00:00.000Z" } };
const connected = (over: Partial<CloudAccountState>): CloudAccountState => ({ status: "connected", account, ...over });
const reasons = () => [...host.querySelectorAll("[data-plan-reasons] li")].map((line) => line.textContent);
const REASONS = [
  "later.dog Cloud keeps your dogs working while your Mac is off.",
  "You can reach them from your iPhone.",
  "Each dog there gets a cloud computer that sleeps when idle, with voice, dictation and included AI under a daily allowance.",
];

describe("Usage & Billing, why later.dog Cloud", () => {
  it("gives three short lines to a signed-out person on this Mac, without the sign-in line over again", async () => {
    await show({ cloudAccount: thisMac({ status: "signed-out" }) });
    expect(reasons()).toEqual(REASONS);
    expect(host.querySelector("[data-settings-group=plan]")?.textContent).toContain("Plan");
    expect(text()).not.toContain("Sign in to use your dogs from your iPhone");
  });

  it("gives them under the plan row to a signed-in person whose plan isn't active", async () => {
    await show({ cloudAccount: thisMac(connected({ entitlement: { plan: "pro", tier: "personal", status: "inactive", expiresAt: 0, version: 1 } })) });
    expect(host.querySelector("[data-plan-row]")?.getAttribute("data-plan-row")).toBe("inactive");
    expect(reasons()).toEqual(REASONS);
  });

  it("keeps them from a person with a Cloud plan", async () => {
    await show({ cloudAccount: thisMac(paid) });
    expect(host.querySelector("[data-plan-row]")).not.toBeNull();
    expect(reasons()).toEqual([]);
  });

  it("keeps them from a person with a computers plan, and while that isn't known", async () => {
    fixture.trial = computersPlan;
    await show({ cloudAccount: thisMac({ status: "signed-out" }) });
    expect(reasons()).toEqual([]);
    fixture.trial = new Error("The later.dog cloud computers service could not be reached");
    await act(async () => root.unmount());
    root = createRoot(host);
    await show({ cloudAccount: thisMac({ status: "signed-out" }) });
    expect(reasons()).toEqual([]);
  });

  it("keeps them off the page that offers the computers plan, which buys no Cloud home", async () => {
    const trials = [
      offered,
      { state: "active", minutes: 30, minutesLeft: 12, expiresAt: "2026-11-20T12:00:00.000Z", planOffered: true },
      { state: "used_up", minutes: 30, expiresAt: "2026-11-20T12:00:00.000Z", planOffered: true },
      { state: "ended", planOffered: true },
    ];
    for (const trial of trials) {
      fixture.trial = trial;
      for (const state of [{ status: "signed-out" }, connected({ entitlement: { plan: "pro", tier: "personal", status: "inactive", expiresAt: 0, version: 1 } })] as CloudAccountState[]) {
        await act(async () => root.unmount());
        root = createRoot(host);
        await show({ cloudAccount: thisMac(state) });
        expect(button("Keep going for $10/month"), JSON.stringify(trial)).toBeDefined();
        expect(reasons(), JSON.stringify(trial)).toEqual([]);
      }
    }
  });

  it("gives them beside a free trial while the computers plan is not for sale", async () => {
    fixture.trial = { state: "offered", minutes: 30, days: 7 };
    await show({ cloudAccount: thisMac({ status: "signed-out" }) });
    expect(button("Start free trial")).toBeDefined();
    expect(reasons()).toEqual(REASONS);
  });

  it("says nothing of them where no account can be read", async () => {
    await show({});
    expect(host.querySelector("[data-plan-reasons]")).toBeNull();
  });
});

describe("Usage & Billing, the meter in the Cloud's window", () => {
  const cloudPlan = () => ({ state: vi.fn(async () => ({ status: "paid" as const })), manage: vi.fn(async () => {}), signOut: vi.fn() });

  it("shows the computer time only when the server answers with a plan, with nothing to buy or cancel", async () => {
    fixture.cloudHome = true;
    fixture.trial = computersPlan;
    await show({ cloudPlan: cloudPlan() });
    const meter = host.querySelector("[data-cloud-plan-meter] [role=meter]");
    expect(meter?.getAttribute("aria-valuenow")).toBe("40");
    expect([...host.querySelectorAll("button")].map((each) => each.textContent)).toEqual(["Manage"]);
  });

  it("asks once for a home with no computers plan, and keeps a plan's meter fresh", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      fixture.cloudHome = true;
      for (const [trial, asked] of [[{ ...computersPlan, plan: undefined }, 1], [computersPlan, 4]] as const) {
        fixture.trial = trial;
        fixture.asked = 0;
        await act(async () => root.unmount());
        root = createRoot(host);
        await show({ cloudPlan: cloudPlan() });
        for (let tick = 0; tick < 3; tick++) await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
        expect(fixture.asked).toBe(asked);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows no meter, row or error without a plan", async () => {
    fixture.cloudHome = true;
    for (const answer of [{ state: "none" }, offered, new Error("unreachable")]) {
      fixture.trial = answer;
      await act(async () => root.unmount());
      root = createRoot(host);
      await show({ cloudPlan: cloudPlan() });
      expect(host.querySelector("[role=meter]")).toBeNull();
      expect(host.querySelector("[data-cloud-trial]")).toBeNull();
      expect(host.querySelector("[role=alert]")).toBeNull();
    }
  });
});
