// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { HomeUpdateState, HomeUpdateStore } from "@/lib/home-update";
import { HomeUpdatePill, homeUpdateWarning } from "./HomeUpdatePill";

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
