// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";

const fixture = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("@/state/store", async (original) => ({ ...await original<typeof import("@/state/store")>(), api: fixture.api }));

import { ApiError } from "@/state/store";
import { MacAccessGroup, type MacAccessView } from "./MacAccessGroup";

const air = { id: "mac-air", name: "Jo's MacBook Air", online: true, mode: "always" as const };
let host: HTMLDivElement;
let root: Root;

async function show(view: MacAccessView) {
  fixture.api.mockImplementation(async (_path: string, init?: { method?: string; body?: string }) => {
    if (init?.method !== "PUT") return view;
    const computers = JSON.parse(init.body ?? "{}").computers as Record<string, MacAccessView["mode"]>;
    return { ...view, macs: view.macs.map((mac) => ({ ...mac, mode: computers[mac.id] ?? mac.mode })) };
  });
  await act(async () => root.render(createElement(MacAccessGroup)));
}

const choice = (mode: string) => host.querySelector<HTMLButtonElement>(`[data-mac-choice="${mode}"]`)!;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  setLocale("en");
  fixture.api.mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("Your Macs in Settings", () => {
  it("shows each connected Mac with Always allow, Ask every time and Never, on Always allow by default", async () => {
    await show({ mode: "always", macs: [air] });
    expect(host.textContent).toContain("Your Macs");
    expect(host.textContent).toContain("Jo's MacBook Air");
    expect([...host.querySelectorAll("[data-mac-choice]")].map((button) => button.textContent)).toEqual(["Always allow", "Ask every time", "Never"]);
    expect(choice("always").getAttribute("aria-checked")).toBe("true");
    expect(host.querySelector('[role="radiogroup"]')!.getAttribute("aria-label")).toBe("Dogs using Jo's MacBook Air");
  });

  it("saves one Mac's choice and shows what the home saved", async () => {
    await show({ mode: "always", macs: [air, { id: "mac-studio", name: "Studio", online: false, mode: "always" }] });
    await act(async () => choice("ask").click());
    expect(fixture.api).toHaveBeenLastCalledWith("/api/mac-access", { method: "PUT", body: JSON.stringify({ computers: { "mac-air": "ask" } }) });
    expect(host.querySelector('[data-mac-access="ask"]')).not.toBeNull();
    expect(host.textContent).toContain("Not connected right now.");
  });

  it("says so in that row when the save fails, and shows nothing without a Mac", async () => {
    await show({ mode: "always", macs: [air] });
    fixture.api.mockRejectedValueOnce(new Error("offline"));
    await act(async () => choice("never").click());
    expect(host.querySelector('[role="alert"]')!.textContent).toBe("Couldn't save. Try again.");
    expect(choice("always").getAttribute("aria-checked")).toBe("true");
    await act(async () => root.unmount());
    root = createRoot(host);
    await show({ mode: "always", macs: [] });
    expect(host.textContent).toBe("");
  });
});

describe("See the screen in Your Macs", () => {
  const LINK = `/api/computer-screens/desktop/4f0e2b8a-3c1d-4e5f-8a9b-0c1d2e3f4a5b/1999999999.${"A".repeat(43)}/`;
  const studio = { id: "mac-studio", name: "Studio", online: false, mode: "always" as const };
  const NEED_SCREEN = "later.dog needs permission to see this Mac's screen. On the Mac, open System Settings → Privacy & Security → Screen & System Audio Recording and turn on later.dog.";

  async function showScreens(join: () => Promise<unknown>, screens: () => Promise<unknown> = async () => ({ macs: [{ id: air.id, online: true }, { id: studio.id, online: false }] })) {
    fixture.api.mockImplementation(async (path: string) => {
      if (path === "/api/mac-access") return { mode: "always", macs: [air, studio] };
      if (path === "/api/computer-screens") return screens();
      if (path === `/api/computer-screens/${air.id}/join`) return join();
      throw new Error(`unexpected ${path}`);
    });
    await act(async () => root.render(createElement(MacAccessGroup)));
  }

  const screenButton = () => host.querySelector<HTMLButtonElement>(`[data-mac-screen="${air.id}"]`);
  const viewerUrl = `${location.origin}/desktop-viewer#${new URLSearchParams({ screen: LINK, name: air.name })}`;

  it("offers it only for a connected Mac and opens it in the app's screen window", async () => {
    const openMac = vi.fn(async () => true);
    vi.stubGlobal("laterdog", { desktopViewer: { openMac } });
    await showScreens(async () => ({ joinUrl: `${location.origin}${LINK}` }));
    expect(screenButton()!.textContent).toBe("See the screen");
    expect(screenButton()!.getAttribute("aria-label")).toBe("See Jo's MacBook Air's screen");
    expect(host.querySelector(`[data-mac-screen="${studio.id}"]`)).toBeNull();
    await act(async () => screenButton()!.click());
    expect(fixture.api).toHaveBeenCalledWith(`/api/computer-screens/${air.id}/join`, { method: "POST", body: "{}", timeoutMs: 20_000 });
    expect(openMac).toHaveBeenCalledWith(viewerUrl, air.name);
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it("opens a new tab in a browser, and shows the Mac's own words when it can't open", async () => {
    const tab = { opener: {} as unknown, location: { replace: vi.fn() }, close: vi.fn() };
    const open = vi.fn(() => tab);
    vi.stubGlobal("open", open);
    let answer: () => Promise<unknown> = async () => ({ joinUrl: `${location.origin}${LINK}` });
    await showScreens(() => answer());
    await act(async () => screenButton()!.click());
    expect(open).toHaveBeenCalledWith("", "_blank");
    expect(tab.opener).toBeNull();
    expect(tab.location.replace).toHaveBeenCalledWith(viewerUrl);

    answer = async () => { throw new ApiError(NEED_SCREEN, 409, { error: NEED_SCREEN, screen: false, need: "screen" }); };
    await act(async () => screenButton()!.click());
    expect(tab.close).toHaveBeenCalledTimes(1);
    expect(host.querySelector('[role="alert"]')!.textContent).toBe(NEED_SCREEN);
  });

  it("offers no screen for the Mac this app runs on", async () => {
    await showScreens(async () => ({ joinUrl: `${location.origin}${LINK}` }), async () => ({ macs: [{ id: air.id, online: true, here: true }] }));
    expect(screenButton()).toBeNull();
    expect(host.textContent).toContain(air.name);
  });

  it("offers nothing when the Cloud can't show screens", async () => {
    await showScreens(async () => ({ joinUrl: `${location.origin}${LINK}` }), async () => { throw new Error("not found"); });
    expect(screenButton()).toBeNull();
  });

  it("opens the screen on this page's own address when the link names the Cloud's, as later.dog Dev's local page gets it", async () => {
    const openMac = vi.fn(async () => true);
    vi.stubGlobal("laterdog", { desktopViewer: { openMac } });
    await showScreens(async () => ({ joinUrl: `https://jo-home.later.dog${LINK}` }));
    await act(async () => screenButton()!.click());
    expect(openMac).toHaveBeenCalledWith(viewerUrl, air.name);
  });

  it("refuses an answer that isn't a screen link", async () => {
    const openMac = vi.fn(async () => true);
    vi.stubGlobal("laterdog", { desktopViewer: { openMac } });
    await showScreens(async () => ({ joinUrl: "https://jo-home.later.dog/api/computer-screens/desktop/elsewhere/" }));
    await act(async () => screenButton()!.click());
    expect(openMac).not.toHaveBeenCalled();
    expect(host.querySelector('[role="alert"]')!.textContent).toBe("Couldn't open this Mac's screen. Try again.");
  });
});
