// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Bot } from "@/state/store";

vi.mock("./ModelPicker", () => ({ ModelPicker: () => null }));
const fixture = vi.hoisted(() => ({ dispatch: vi.fn() }));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return {
    ...original,
    useStore: () => ({
      state: { ...original.initialState, instances: [{ instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", capabilities: { queueing: true } }] },
      dispatch: fixture.dispatch,
    }),
  };
});
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));

const { Composer } = await import("./Composer");
const { setLocale } = await import("@/lib/i18n");

let host: HTMLDivElement;
let root: Root;
let calls: string[];

const dog = (id: string, busy: boolean): Bot => ({
  id, threadId: `thread-${id}`, name: "Biscuit", title: "", description: "", color: "green",
  notifications: true, unread: false, messages: [], busy, modelSelection: { instanceId: "claude", model: "claude-fake" },
});

async function attach(bot: Bot) {
  await act(async () => root.render(createElement("div", { "data-tour": "composer" }, createElement(Composer, { bot }))));
  const input = host.querySelector<HTMLInputElement>('input[type="file"]')!;
  const picked = new DataTransfer();
  picked.items.add(new File(["# notes"], "handoff.md", { type: "text/markdown" }));
  Object.defineProperty(input, "files", { configurable: true, value: picked.files });
  await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  calls = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string | URL | Request) => {
    calls.push(String(url instanceof Request ? url.url : url));
    return new Response("{}", { status: 200 });
  }));
  vi.stubGlobal("requestAnimationFrame", (run: () => void) => { run(); return 0; });
  setLocale("en");
  fixture.dispatch.mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("tells the home the person is there as soon as a file starts going up, so a sleeping chat starts coming back", async () => {
  await attach(dog("upload-warms", false));
  expect(calls.some((url) => url.endsWith("/api/bots/upload-warms/warm"))).toBe(true);
});

it("leaves a dog that is already working alone", async () => {
  await attach(dog("upload-busy", true));
  expect(calls.some((url) => url.includes("/api/bots/upload-busy/warm"))).toBe(false);
});
