// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import { publishLiveFrame, publishMissedFrames } from "@/lib/live-events";
import type { EgressView } from "@/lib/egress";

const fixture = vi.hoisted(() => ({ api: vi.fn(), owner: true as boolean | null }));
vi.mock("@/state/store", async (original) => ({ ...await original<typeof import("@/state/store")>(), api: fixture.api }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => fixture.owner }));

import { MacInternetGroup } from "./MacInternetGroup";

const LIMITS = "Some traffic still leaves from later.dog Cloud: model providers.";
const air = { id: "mac-air", name: "Jo's MacBook Air", online: true, ready: true };
const offView: EgressView = { on: false, via: "cloud", mac: air, why: "off", limits: LIMITS };
const macView: EgressView = { on: true, via: "mac", mac: air, limits: LIMITS };
const offlineView: EgressView = { on: true, via: "cloud", mac: { ...air, online: false, ready: false }, why: "mac-offline", limits: LIMITS };

let host: HTMLDivElement;
let root: Root;

async function show(view: EgressView, saved: EgressView = macView) {
  fixture.api.mockImplementation(async (_path: string, init?: { method?: string }) => init?.method === "PUT" ? saved : view);
  await act(async () => root.render(createElement(MacInternetGroup)));
}

const toggle = () => host.querySelector<HTMLButtonElement>('[role="switch"]')!;
const status = () => host.querySelector('[role="status"]')!;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLocale("en");
  fixture.api.mockReset();
  fixture.owner = true;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("Use my Mac's internet in Settings", () => {
  it("shows one switch, off, saying traffic leaves from later.dog Cloud, without the limits", async () => {
    await show(offView);
    expect(fixture.api).toHaveBeenCalledWith("/api/egress", { timeoutMs: 5_000 });
    expect(host.textContent).toContain("Use my Mac's internet");
    expect(host.querySelectorAll('[role="switch"]').length).toBe(1);
    expect(toggle().getAttribute("aria-checked")).toBe("false");
    expect(status().textContent).toBe("Off. Dogs' web traffic leaves from later.dog Cloud.");
    expect(host.querySelector("[data-egress-limits]")).toBeNull();
  });

  it("turns it on with a PUT and says the Mac carries the traffic, with what still leaves from later.dog Cloud", async () => {
    await show(offView);
    await act(async () => toggle().click());
    expect(fixture.api).toHaveBeenLastCalledWith("/api/egress", { method: "PUT", body: JSON.stringify({ on: true }) });
    expect(toggle().getAttribute("aria-checked")).toBe("true");
    expect(status().getAttribute("data-egress-via")).toBe("mac");
    expect(status().textContent).toBe("On. Dogs' web traffic leaves through Jo's MacBook Air now.");
    expect(host.querySelector("[data-egress-limits]")!.textContent).toBe(LIMITS);
  });

  it("says why traffic leaves from later.dog Cloud while the switch is on", async () => {
    await show(offlineView);
    expect(toggle().getAttribute("aria-checked")).toBe("true");
    expect(status().getAttribute("data-egress-why")).toBe("mac-offline");
    expect(status().textContent).toBe("On, but dogs' web traffic leaves from later.dog Cloud for now. Waiting for Jo's MacBook Air to come online.");
  });

  it("puts the switch back and says it could not change when the PUT fails", async () => {
    await show(offView);
    let refuse: (cause: Error) => void = () => {};
    fixture.api.mockImplementationOnce(() => new Promise((_resolve, reject) => { refuse = reject; }));
    await act(async () => toggle().click());
    expect(toggle().getAttribute("aria-checked")).toBe("true");
    expect(toggle().disabled).toBe(true);
    await act(async () => refuse(new Error("Only the owner can choose where dogs' web traffic leaves from.")));
    expect(toggle().getAttribute("aria-checked")).toBe("false");
    expect(toggle().disabled).toBe(false);
    expect(host.querySelector('[role="alert"]')!.textContent).toBe("Couldn't change that. Try again.");
    expect(status().textContent).toBe("Off. Dogs' web traffic leaves from later.dog Cloud.");
  });

  it("drops the failure once a newer state arrives from the home", async () => {
    await show(offView);
    fixture.api.mockRejectedValueOnce(new Error("Couldn't reach later.dog Cloud."));
    await act(async () => toggle().click());
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
    await act(async () => publishLiveFrame({ kind: "egress", egress: macView }));
    expect(toggle().getAttribute("aria-checked")).toBe("true");
    expect(status().textContent).toBe("On. Dogs' web traffic leaves through Jo's MacBook Air now.");
    expect(host.querySelector('[role="alert"]')).toBeNull();
    fixture.api.mockRejectedValueOnce(new Error("Couldn't reach later.dog Cloud."));
    await act(async () => toggle().click());
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
    fixture.api.mockResolvedValueOnce(offlineView);
    await act(async () => publishMissedFrames());
    expect(status().getAttribute("data-egress-why")).toBe("mac-offline");
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it("follows the home's egress broadcasts and reloads after missed frames", async () => {
    await show(macView);
    await act(async () => publishLiveFrame({ kind: "egress", egress: offlineView }));
    expect(status().getAttribute("data-egress-why")).toBe("mac-offline");
    await act(async () => publishLiveFrame({ kind: "sections", sections: [] }));
    expect(status().getAttribute("data-egress-why")).toBe("mac-offline");
    fixture.api.mockResolvedValueOnce(offView);
    await act(async () => publishMissedFrames());
    expect(toggle().getAttribute("aria-checked")).toBe("false");
    await act(async () => root.unmount());
    root = createRoot(host);
    await act(async () => publishLiveFrame({ kind: "egress", egress: macView }));
    expect(host.textContent).toBe("");
  });

  it("keeps a broadcast that lands before the first answer", async () => {
    let answer: (view: EgressView) => void = () => {};
    fixture.api.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    await act(async () => root.render(createElement(MacInternetGroup)));
    await act(async () => publishLiveFrame({ kind: "egress", egress: macView }));
    await act(async () => answer(offView));
    expect(toggle().getAttribute("aria-checked")).toBe("true");
  });

  it("shows nothing to anyone but the owner, and nothing before the home answers", async () => {
    fixture.owner = false;
    await show(macView);
    expect(host.textContent).toBe("");
    expect(fixture.api).not.toHaveBeenCalled();
    fixture.owner = null;
    await act(async () => root.render(createElement(MacInternetGroup)));
    expect(host.textContent).toBe("");
    fixture.owner = true;
    fixture.api.mockRejectedValue(new Error("Not found"));
    await act(async () => root.unmount());
    root = createRoot(host);
    await act(async () => root.render(createElement(MacInternetGroup)));
    expect(host.textContent).toBe("");
  });
});
