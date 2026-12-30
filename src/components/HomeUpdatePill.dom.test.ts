// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { HomeUpdateState, HomeUpdateStore } from "@/lib/home-update";
import { HomeUpdatePill, homeUpdateWarning } from "./HomeUpdatePill";
import { UpdateOffer } from "./UpdateOffer";

function fakeStore(first: HomeUpdateState, restarted = true) {
  let state = first;
  const listeners = new Set<() => void>();
  const set = (next: HomeUpdateState) => { state = next; for (const listener of listeners) listener(); };
  const store: HomeUpdateStore = {
    subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
    state: () => state,
    restart: vi.fn(async () => { if (restarted) set({ ...state, restarting: true }); else set({ waiting: false, restarting: false, working: [] }); return restarted; }),
    refresh: async () => {},
  };
  return { store, set };
}

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const show = (store: HomeUpdateStore) => act(() => root.render(createElement(HomeUpdatePill, { store })));
const pill = () => host.querySelector<HTMLButtonElement>("[data-home-update-pill]");
const dialog = () => document.querySelector<HTMLElement>("[data-home-update-dialog]");
const confirm = () => document.querySelector<HTMLButtonElement>("[data-home-update-confirm]")!;

describe("the home update pill", () => {
  it("shows nothing while no update waits", () => {
    show(fakeStore({ waiting: false, restarting: false, working: [] }).store);
    expect(pill()).toBeNull();
  });

  it("says an update is ready and restarts nothing until the person confirms", () => {
    const { store } = fakeStore({ waiting: true, restarting: false, working: ["Rex", "Pepper"] });
    show(store);
    expect(pill()?.textContent).toBe("Update ready");
    act(() => pill()!.click());
    expect(dialog()?.textContent).toContain("2 dogs are working and pick up from their last saved step after the restart.");
    expect(store.restart).not.toHaveBeenCalled();
  });

  it("restarts on Restart now and shows Restarting while the home switches", async () => {
    const { store } = fakeStore({ waiting: true, restarting: false, working: ["Rex"] });
    show(store);
    act(() => pill()!.click());
    expect(dialog()?.textContent).toContain("Rex is working and picks up from its last saved step");
    await act(async () => { confirm().click(); });
    expect(store.restart).toHaveBeenCalledTimes(1);
    expect(pill()?.getAttribute("data-home-update-pill")).toBe("restarting");
    expect(confirm().disabled).toBe(true);
  });

  it("goes away once the home is on its new code", () => {
    const { store, set } = fakeStore({ waiting: true, restarting: true, working: [] });
    show(store);
    act(() => set({ waiting: false, restarting: false, working: [] }));
    expect(pill()).toBeNull();
    expect(dialog()).toBeNull();
  });

  it("names what a restart costs by how many dogs are working", () => {
    expect(homeUpdateWarning([])).toBe("Takes a few seconds. Your dogs and chats are kept.");
    expect(homeUpdateWarning(["Rex"])).toContain("Rex is working");
    expect(homeUpdateWarning(["Rex", "Pepper", "Bo"])).toContain("3 dogs are working");
  });
});

describe("one update button", () => {
  const offer = (store: HomeUpdateStore, status: "downloaded" | "idle") => {
    const install = vi.fn(async () => {});
    Object.assign(window, { laterdog: { updater: { onState: (listener: (state: object) => void) => { listener({ status, version: "9.9.9" }); return () => {}; }, install, check: vi.fn() } } });
    act(() => root.render(createElement(UpdateOffer, { store })));
    return install;
  };
  const buttons = () => [...host.querySelectorAll("button")];

  afterEach(() => { Reflect.deleteProperty(window, "laterdog"); });

  it("shows one button when the home and the app both have an update, and one confirm does both", async () => {
    const { store } = fakeStore({ waiting: true, restarting: false, working: ["Rex"] });
    const install = offer(store, "downloaded");
    expect(buttons()).toHaveLength(1);
    act(() => pill()!.click());
    expect(dialog()?.textContent).toContain("app updates too and reopens");
    expect(confirm().textContent).toBe("Update and restart");
    expect(install).not.toHaveBeenCalled();
    await act(async () => { confirm().click(); });
    expect(store.restart).toHaveBeenCalledTimes(1);
    expect(install).toHaveBeenCalledWith("9.9.9");
  });

  it("still updates the app when the home no longer had one waiting", async () => {
    const { store } = fakeStore({ waiting: true, restarting: false, working: [] }, false);
    const install = offer(store, "downloaded");
    act(() => pill()!.click());
    await act(async () => { confirm().click(); });
    expect(install).toHaveBeenCalledWith("9.9.9");
  });

  it("installs the app within the click itself, while the home has not answered yet", () => {
    const { store } = fakeStore({ waiting: true, restarting: false, working: [] });
    store.restart = vi.fn(() => new Promise<boolean>(() => {}));
    const install = offer(store, "downloaded");
    act(() => pill()!.click());
    act(() => confirm().click());
    expect(store.restart).toHaveBeenCalledTimes(1);
    expect(install).toHaveBeenCalledWith("9.9.9");
  });

  it("says when the home did not restart and lets them try again", async () => {
    const { store } = fakeStore({ waiting: true, restarting: false, working: [] });
    store.restart = vi.fn(async () => false);
    offer(store, "downloaded");
    act(() => pill()!.click());
    await act(async () => { confirm().click(); });
    expect(dialog()?.textContent).toContain("Nothing was restarted.");
    expect(confirm().disabled).toBe(false);
  });

  it("is the home's button alone when only the home has an update", () => {
    const { store } = fakeStore({ waiting: true, restarting: false, working: [] });
    offer(store, "idle");
    expect(buttons()).toHaveLength(1);
    act(() => pill()!.click());
    expect(confirm().textContent).toBe("Restart now");
  });

  it("is the app's button alone when only the app has an update", () => {
    const { store } = fakeStore({ waiting: false, restarting: false, working: [] });
    offer(store, "downloaded");
    expect(buttons()).toHaveLength(1);
    expect(host.querySelector("[data-update-pill]")).not.toBeNull();
  });
});
