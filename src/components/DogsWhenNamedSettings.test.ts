// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({ api: vi.fn(), dispatch: vi.fn(), on: false }));
vi.mock("@/state/store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/store")>(),
  api: fixture.api,
  useStore: () => ({ state: { config: { profile: { name: "", email: "", ...(fixture.on ? { dogsWhenNamed: true } : {}) } } }, dispatch: fixture.dispatch }),
}));

const { DogsWhenNamedGroup } = await import("./DogsWhenNamedSettings");

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  fixture.api.mockReset();
  fixture.dispatch.mockReset();
  fixture.on = false;
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const render = () => act(() => root.render(createElement(DogsWhenNamedGroup)));
const settle = () => act(async () => { for (let round = 0; round < 5; round += 1) await Promise.resolve(); });
const toggle = () => host.querySelector<HTMLButtonElement>("[role=switch]")!;

describe("Only dogs I name in Settings", () => {
  it("is off until the person turns it on, and saves the choice", async () => {
    fixture.api.mockResolvedValue({ profile: { dogsWhenNamed: true } });
    render();
    expect(toggle().getAttribute("aria-checked")).toBe("false");
    expect(host.textContent).toContain("Only dogs I name");
    act(() => toggle().click());
    await settle();
    expect(fixture.api).toHaveBeenCalledWith("/api/config", expect.objectContaining({ method: "PUT", body: JSON.stringify({ profile: { dogsWhenNamed: true } }) }));
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "profileSaved", profile: { dogsWhenNamed: true } });
  });

  it("shows on when saved on and turns off again", async () => {
    fixture.on = true;
    fixture.api.mockResolvedValue({ profile: {} });
    render();
    expect(toggle().getAttribute("aria-checked")).toBe("true");
    act(() => toggle().click());
    await settle();
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "profileSaved", profile: { dogsWhenNamed: false } });
  });

  it("says so when the choice could not be saved", async () => {
    fixture.api.mockRejectedValue(new Error("offline"));
    render();
    act(() => toggle().click());
    await settle();
    expect(host.querySelector("[role=alert]")?.textContent).toContain("Try again");
    expect(fixture.dispatch).not.toHaveBeenCalled();
  });
});
