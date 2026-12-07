// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const picker = vi.hoisted(() => ({ onOpenChange: undefined as ((open: boolean) => void) | undefined }));

vi.mock("./ModelPicker", async () => {
  const react = await import("react");
  return {
    ModelPicker: ({ onOpenChange }: { onOpenChange?: (open: boolean) => void }) => {
      picker.onOpenChange = onOpenChange;
      return react.createElement("button", { type: "button", "data-chat-ai": "" }, "Model");
    },
  };
});
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return {
    ...original,
    useStore: () => ({
      state: {
        ...original.initialState,
        instances: [{ instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", capabilities: { queueing: true } }],
      },
      dispatch: vi.fn(),
    }),
  };
});

import type { Bot } from "@/state/store";

const { Composer } = await import("./Composer");
const { leavesComposer, showsModelPill } = await import("@/lib/composer-engaged");
const { setLocale } = await import("@/lib/i18n");

let host: HTMLDivElement;
let outside: HTMLButtonElement;
let root: Root;
let count = 0;

const juniper = (threadId: string): Bot => ({
  id: "juniper", threadId, name: "Juniper", title: "", description: "", color: "green",
  notifications: true, unread: false, messages: [], busy: false,
  modelSelection: { instanceId: "claude", model: "claude-fake" },
});

const mount = async (threadId = `model-pill-${++count}`) => {
  await act(async () => root.render(createElement(Composer, { bot: juniper(threadId) })));
};
const pill = () => host.querySelector("[data-model-pill][data-shown] [data-chat-ai]");
const slot = () => host.querySelector<HTMLElement>("[data-model-pill]")!;
const field = () => host.querySelector("textarea")!;
const press = async (target: EventTarget, type: "pointerdown" | "keydown") => {
  await act(async () => { target.dispatchEvent(new Event(type, { bubbles: true, cancelable: true })); });
};
const insert = async (letters: string) => {
  await act(async () => {
    const input = field();
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, input.value + letters);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200 })));
  setLocale("en");
  picker.onOpenChange = undefined;
  host = document.createElement("div");
  outside = document.createElement("button");
  document.body.append(host, outside);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  outside.remove();
  vi.unstubAllGlobals();
});

describe("the model pill in the composer", () => {
  it("stays away while the box only has the focus it gets when the chat opens", async () => {
    await mount();
    expect(pill()).toBeNull();
  });

  it("shows once you tap into the box", async () => {
    await mount();
    await press(field(), "pointerdown");
    expect(pill()).not.toBeNull();
  });

  it("shows once you type", async () => {
    await mount();
    await press(field(), "keydown");
    expect(pill()).not.toBeNull();
  });

  it("shows once text goes in without a key, as with paste or dictation", async () => {
    await mount();
    await insert("H");
    await insert("a");
    expect(field().value).toBe("Ha");
    expect(pill()).not.toBeNull();
  });

  it("goes away when you tap outside the composer", async () => {
    await mount();
    await press(field(), "pointerdown");
    await press(document.body, "pointerdown");
    expect(pill()).toBeNull();
  });

  it("goes away when the focus moves to something outside the composer", async () => {
    await mount();
    await press(field(), "pointerdown");
    await act(async () => { field().dispatchEvent(new FocusEvent("focusout", { bubbles: true, relatedTarget: outside })); });
    expect(pill()).toBeNull();
  });

  it("stays while the window loses focus with the box still in use", async () => {
    await mount();
    await press(field(), "pointerdown");
    await act(async () => { field().dispatchEvent(new FocusEvent("focusout", { bubbles: true, relatedTarget: null })); });
    expect(pill()).not.toBeNull();
  });

  it("stays while its menu is open and leaves when the menu closes outside the box", async () => {
    await mount();
    await press(field(), "pointerdown");
    await act(async () => picker.onOpenChange?.(true));
    await press(document.body, "pointerdown");
    expect(pill()).not.toBeNull();
    await act(async () => picker.onOpenChange?.(false));
    expect(pill()).toBeNull();
  });

  it("starts hidden again in another chat", async () => {
    await mount("model-pill-first");
    await press(field(), "pointerdown");
    expect(pill()).not.toBeNull();
    await mount("model-pill-second");
    expect(pill()).toBeNull();
  });
});

describe("the hidden model pill", () => {
  it("keeps its place, out of reach of the pointer, the keyboard and screen readers", async () => {
    await mount();
    expect(slot().hasAttribute("inert")).toBe(true);
    expect(slot().getAttribute("aria-hidden")).toBe("true");
    expect(slot().className.split(" ")).toEqual(expect.arrayContaining(["opacity-0", "pointer-events-none"]));
  });

  it("fades in without being built again, so nothing in the box moves under the first key", async () => {
    await mount();
    const before = host.querySelector("[data-chat-ai]");
    await press(field(), "keydown");
    expect(host.querySelector("[data-chat-ai]")).toBe(before);
    expect(slot().hasAttribute("inert")).toBe(false);
    expect(slot().hasAttribute("aria-hidden")).toBe(false);
    expect(slot().className.split(" ")).toContain("opacity-100");
  });
});

describe("when the composer counts as in use", () => {
  it("shows the pill while in use or while its menu is open", () => {
    expect(showsModelPill({ engaged: false, menuOpen: false })).toBe(false);
    expect(showsModelPill({ engaged: true, menuOpen: false })).toBe(true);
    expect(showsModelPill({ engaged: false, menuOpen: true })).toBe(true);
  });

  it("lets go only when the next focus is a known place outside the composer", () => {
    const surface = document.createElement("div");
    const inner = document.createElement("button");
    surface.append(inner);
    expect(leavesComposer(surface, inner)).toBe(false);
    expect(leavesComposer(surface, document.createElement("button"))).toBe(true);
    expect(leavesComposer(surface, null)).toBe(false);
  });
});
