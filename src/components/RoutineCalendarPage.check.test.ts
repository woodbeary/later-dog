// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot } from "@/state/store";
import type { Routine } from "../../shared/routines";

const fixture = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("@/state/store", async (original) => {
  const actual = await original<typeof import("@/state/store")>();
  return { ...actual, useStore: () => ({ state: actual.initialState, dispatch: vi.fn() }) };
});
vi.mock("@/state/store-selectors", async (original) => ({ ...await original<typeof import("@/state/store-selectors")>(), ...await (await import("@/testing/store-selectors")).selectorsOverMockedStore() }));
vi.mock("./bot-settings/BotEditorContext", () => ({ useBotEditor: () => ({ request: fixture.request }) }));
vi.mock("./DesktopCapabilities", async (original) => ({
  ...await original<typeof import("./DesktopCapabilities")>(),
  useDesktopCapabilities: () => ({ capabilities: { host: {}, dictation: { available: false } }, ready: true }),
}));
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));

const { EventEditor } = await import("./RoutineCalendarPage");

const bot = {
  id: "runner", threadId: "execution", name: "Runner", title: "", description: "", color: "green",
  notifications: true, unread: false, busy: false, messages: [],
  modelSelection: { instanceId: "test", model: "test" },
} as Bot;
const routine: Routine = {
  id: "inbox", name: "Inbox", prompt: "Read the news.", target: "bot", botId: bot.id, runOn: "dog", enabled: true,
  schedule: { type: "daily", time: "09:00", weekdays: [1, 2, 3, 4, 5] }, durationMinutes: 30,
  check: { command: "./inbox.sh" }, nextRunAt: null, createdAt: 1, updatedAt: 1,
};

let host: HTMLDivElement;
let root: Root;
beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  fixture.request.mockReset().mockResolvedValue({ routine });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(createElement(EventEditor, {
    seed: { kind: "routine", at: Date.now(), durationMinutes: 30, botIds: [bot.id], routine },
    bots: [bot], onClose: vi.fn(), onSavedCall: vi.fn(),
  })));
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const press = async (label: string) => act(async () => {
  [...document.querySelectorAll("button")].find((button) => button.textContent === label)!.click();
});
const sent = () => JSON.parse(fixture.request.mock.calls[0]![1].body);

describe("the editor of a routine with a check", () => {
  it("shows the command and leaves it alone on an ordinary save", async () => {
    expect(document.querySelector("[data-routine-check] pre")!.textContent).toBe("./inbox.sh");
    await press("Save");
    expect(sent()).not.toHaveProperty("check");
  });

  it("removes the check on save when asked to", async () => {
    await press("Remove the check");
    await press("Save");
    expect(sent().check).toBeNull();
  });
});
