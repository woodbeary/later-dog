// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./ModelPicker", () => ({ ModelPicker: () => null }));
import type { Bot, Message } from "@/state/store";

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
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));

const { Composer } = await import("./Composer");
const { setLocale } = await import("@/lib/i18n");

const trickCard = (suggested: boolean): Message => ({
  id: `card-${suggested}`, at: 1, role: "bot", kind: "options",
  card: {
    title: 'Enable trick "weekly-report"?', subtitle: "Files the weekly report.", options: ["Enable", "Deny"], tool: "stage_skill", requestId: "r1",
    skillRequest: { version: 1, requestId: "r1", botId: "biscuit", threadId: "thread-a", stagedId: "s1", action: "create", name: "weekly-report", gist: "Files the weekly report.", preview: "x", sha256: "a".repeat(64), warnings: [], createdAt: 1, ...(suggested ? { suggested: true } : {}) },
  },
});

let host: HTMLDivElement;
let root: Root;

const show = async (message: Message) => {
  const bot: Bot = {
    id: "biscuit", threadId: `thread-${message.id}`, name: "Biscuit", title: "", description: "", color: "green",
    notifications: true, unread: false, messages: [message], busy: false,
    modelSelection: { instanceId: "claude", model: "claude-fake" },
  };
  await act(async () => root.render(createElement(Composer, { key: message.id, bot })));
  return { field: host.querySelector("textarea")!, buttons: [...host.querySelectorAll("button")].map((button) => button.textContent) };
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200 })));
  setLocale("en");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("a trick card in the composer", () => {
  it("leaves the person typing when the trick was only suggested, with both answers still there", async () => {
    const suggested = await show(trickCard(true));
    expect(suggested.field.disabled).toBe(false);
    expect(suggested.buttons).toEqual(expect.arrayContaining(["Enable", "Don't allow"]));
    const asked = await show(trickCard(false));
    expect(asked.field.disabled).toBe(true);
    expect(asked.buttons).toEqual(expect.arrayContaining(["Enable", "Don't allow"]));
  });
});
