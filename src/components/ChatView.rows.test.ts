// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AppState, Bot, InstanceInfo, Message } from "@/state/store";

const renders = vi.hoisted(() => ({ botText: 0, userText: 0, toolChip: 0 }));
const guest = vi.hoisted(() => ({ canWrite: true as boolean | null }));
vi.mock("./ChatMarkdown", async (importOriginal) => ({
  ...await importOriginal<typeof import("./ChatMarkdown")>(),
  ChatMarkdown: ({ text }: { text: string }) => {
    renders.botText++;
    return createElement("p", null, text);
  },
}));
vi.mock("./MentionText", async (importOriginal) => ({
  ...await importOriginal<typeof import("./MentionText")>(),
  MentionText: ({ text, faces }: { text: string; faces?: boolean }) => {
    if (faces) renders.userText++;
    return createElement("span", null, text);
  },
}));
vi.mock("./ToolActivity", async (importOriginal) => ({
  ...await importOriginal<typeof import("./ToolActivity")>(),
  ToolActivity: ({ tool }: { tool: { name: string } }) => {
    renders.toolChip++;
    return createElement("span", null, tool.name);
  },
}));
vi.mock("./DesktopCapabilities", async (importOriginal) => ({
  ...await importOriginal<typeof import("./DesktopCapabilities")>(),
  useDesktopCapabilities: () => ({ capabilities: { dictation: { available: false }, host: { packaged: true, platform: "other" }, localComputer: { available: false } }, ready: true }),
}));
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("@/lib/cloud-guest", () => ({ useCanWriteIn: () => guest.canWrite }));
vi.mock("./ModelPicker", () => ({ ModelPicker: () => null }));

const { ChatView } = await import("./ChatView");
const { BotEditorStore, initialState, reducer } = await import("@/state/store");
const { t } = await import("@/lib/i18n");
const { forgetNativeRuns } = await import("@/lib/native-runs-state");

const message = (id: string, parentId: string | undefined, fields: Partial<Message>): Message =>
  ({ id, parentId, role: "bot", kind: "text", at: new Date(2026, 9, 3, 9, Number(id.slice(1))).getTime(), ...fields });
const messages: Message[] = [];
for (let turn = 0; turn < 3; turn++) {
  const at = turn * 3;
  messages.push(
    message(`m${at}`, messages.at(-1)?.id, { role: "user", text: `Question ${turn}` }),
    message(`m${at + 1}`, `m${at}`, { kind: "activity", tool: { name: `Read file ${turn}`, ok: turn < 2 ? true : undefined } }),
  );
  if (turn < 2) messages.push(message(`m${at + 2}`, `m${at + 1}`, { text: `Answer ${turn}` }));
}
const running = messages.at(-1)!;

const profile = (id: string, extra: Partial<Bot> = {}): Bot => ({
  id, threadId: `${id}-thread`, name: id, title: "", description: "", color: "green",
  notifications: true, unread: false, busy: false, messages: [], modelSelection: { instanceId: "test", model: "m" },
  tasks: [{ threadId: `${id}-thread`, title: "Thread", createdAt: 1, busy: false, activity: "idle", modelSelection: { instanceId: "test", model: "m" }, approvalMode: "ask" }],
  ...extra,
});

let state: AppState = {
  ...initialState,
  connected: true,
  selectedId: "pepper",
  bots: [profile("pepper", { messages, activeLeafId: running.id }), profile("scout")],
  instances: [{ instanceId: "test", driverKind: "codex", displayName: "Test", snapshot: { state: "available" } } as InstanceInfo],
  config: { features: { showToolCalls: true } } as AppState["config"],
};
const dispatch = vi.fn();
let root: Root;
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
async function draw() {
  const value = { state, dispatch, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} };
  const children = createElement(ChatView, { bot: state.bots.find((bot) => bot.id === "pepper")! });
  flushSync(() => root.render(createElement(BotEditorStore, { value, children })));
  await settle();
}
async function rowRendersAfter(change: (current: AppState) => AppState) {
  renders.botText = renders.userText = renders.toolChip = 0;
  state = change(state);
  await draw();
  return { ...renders };
}

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 9, 3, 23, 0));
  vi.stubGlobal("fetch", () => new Promise(() => {}));
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await draw();
  await settle();
});
afterAll(() => {
  root.unmount();
  forgetNativeRuns();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("chat transcript rows", () => {
  it("draws every bubble once on mount, and no tool pill or tool card even with the old setting on", () => {
    expect(document.querySelectorAll("[data-mid]")).toHaveLength(messages.filter((row) => row.kind !== "activity").length);
    expect(document.body.textContent).toContain("Today");
    expect(document.body.textContent).toContain("Answer 1");
    expect(document.body.textContent).not.toContain("Read file");
    expect(document.querySelector('[data-testid="tool-activity"], pre.font-mono')).toBeNull();
    expect(renders.toolChip).toBe(0);
  });

  it("opens a delegated Needs you proxy at its exact source card", async () => {
    const proxy = message("m9", running.id, {

      needsYou: { botId: "scout", botName: "Kennel", threadId: "scout-task", messageId: "cloudflare-sign-in", label: "Sign in to Cloudflare", status: "waiting" },
    });
    await rowRendersAfter((current) => reducer(current, { type: "messageAdded", threadId: "pepper-thread", message: proxy }));
    const row = document.querySelector<HTMLElement>('[data-mid="m9"] [data-needs-you-proxy]')!;
    expect(row.textContent).toBe("Kennel needs you: Sign in to CloudflareNot nowOpen");
    expect(row.textContent).not.toContain("password");
    dispatch.mockClear();
    flushSync(() => row.querySelector<HTMLButtonElement>("[data-needs-you-open]")!.click());
    expect(dispatch.mock.calls.map(([action]) => action)).toEqual([
      { type: "select", id: "scout" },
      { type: "openTask", botId: "scout", threadId: "scout-task" },
      { type: "focusMessage", threadId: "scout-task", messageId: "cloudflare-sign-in" },
    ]);
  });

  it("opens a Needs you proxy without reopening the task once the other dog is already on it", async () => {
    await rowRendersAfter((current) => ({ ...current, bots: current.bots.map((bot) => (bot.id === "scout" ? { ...bot, threadId: "scout-task" } : bot)) }));
    dispatch.mockClear();
    flushSync(() => document.querySelector<HTMLButtonElement>('[data-mid="m9"] [data-needs-you-open]')!.click());
    expect(dispatch.mock.calls.map(([action]) => action)).toEqual([
      { type: "select", id: "scout" },
      { type: "focusMessage", threadId: "scout-task", messageId: "cloudflare-sign-in" },
    ]);
  });

  it("closes a Needs you proxy for now from its own row, and opens the card when it can't be closed", async () => {
    const sent: Array<{ url: string; body: unknown }> = [];
    let answer = 200;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      if (!url.includes("/needs-you/")) return new Response(JSON.stringify({ error: "not in this test" }), { status: 404 });
      sent.push({ url, body: JSON.parse(String(init?.body)) });
      return new Response(JSON.stringify(answer === 200 ? { dismissed: true } : { error: "This can't be closed right now. Open it to answer it." }), { status: answer });
    }));
    try {
      const notNow = () => document.querySelector<HTMLButtonElement>('[data-mid="m9"] [data-needs-you-not-now]')!;
      expect(notNow().textContent).toBe("Not now");
      dispatch.mockClear();
      flushSync(() => notNow().click());
      await vi.waitFor(() => expect(sent).toEqual([{ url: "/api/bots/scout/needs-you/cloudflare-sign-in/dismiss", body: { threadId: "scout-task" } }]));
      expect(dispatch).not.toHaveBeenCalled();
      answer = 409;
      flushSync(() => notNow().click());
      await vi.waitFor(() => expect(dispatch.mock.calls.map(([action]) => action)).toContainEqual({ type: "focusMessage", threadId: "scout-task", messageId: "cloudflare-sign-in" }));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("offers no Not now on a Needs you proxy that is already settled", async () => {
    const settled = message("m9", running.id, {
      needsYou: { botId: "scout", botName: "Kennel", threadId: "scout-task", messageId: "cloudflare-sign-in", label: "Sign in to Cloudflare", status: "dismissed" },
    });
    await rowRendersAfter((current) => reducer(current, { type: "messagePatched", threadId: "pepper-thread", message: settled }));
    const row = document.querySelector<HTMLElement>('[data-mid="m9"] [data-needs-you-proxy]')!;
    expect(row.dataset.needsYouProxy).toBe("dismissed");
    expect(row.textContent).toContain("Kennel: Sign in to Cloudflare · Closed");
    expect(row.querySelector("[data-needs-you-not-now]")).toBeNull();
    expect(row.querySelector("[data-needs-you-open]")).not.toBeNull();
  });

  it("renders no row when another bot changes", async () => {
    const scout = state.bots.find((bot) => bot.id === "scout")!;
    expect(await rowRendersAfter((current) => reducer(current, { type: "botPatched", bot: { ...scout, busy: true } })))
      .toEqual({ botText: 0, userText: 0, toolChip: 0 });
  });

  it("renders no row when this bot changes in a way no row shows", async () => {
    expect(await rowRendersAfter((current) => {
      const { messages: _transcript, ...frame } = current.bots.find((bot) => bot.id === "pepper")!;
      return reducer(current, { type: "botPatched", bot: { ...frame, turnStartedAt: 5, tasks: frame.tasks?.map((task) => ({ ...task, updatedAt: 99 })) } });
    })).toEqual({ botText: 0, userText: 0, toolChip: 0 });
  });

  it("renders no row when a step changes", async () => {
    expect(await rowRendersAfter((current) => reducer(current, {
      type: "messagePatched", threadId: "pepper-thread", message: { ...running, tool: { name: "Read file 2, page 2" } },
    }))).toEqual({ botText: 0, userText: 0, toolChip: 0 });
    expect(document.body.textContent).not.toContain("Read file 2, page 2");
  });

  it("moves Today on to Yesterday after midnight, at the next store event", async () => {
    vi.setSystemTime(new Date(2026, 9, 4, 0, 30));
    const scout = state.bots.find((bot) => bot.id === "scout")!;
    await rowRendersAfter((current) => reducer(current, { type: "botPatched", bot: { ...scout, unread: true } }));
    expect(document.body.textContent).toContain("Yesterday");
    expect(document.body.textContent).not.toContain("Today");
  });

  it("shows React, Copy and Reply on hover, plus Edit on the person's messages, with View source under More on answers and Save as command under More on the person's", () => {
    const row = (mid: string) => [...document.querySelectorAll(`[data-mid="${mid}"] [data-testid="message-actions"] > button`)]
      .map((button) => button.getAttribute("aria-label"));
    expect(row("m5")).toEqual([t("chat.reaction.open"), t("chat.copyMessage"), t("chat.replyToMessage")]);
    expect(row("m3")).toEqual([t("chat.editMessage"), t("chat.reaction.open"), t("chat.copyMessage"), t("chat.replyToMessage")]);
    expect(document.querySelectorAll(`[data-mid="m3"] [aria-label="${t("chat.messageActions")}"]`).length).toBeGreaterThan(0);
    expect(document.querySelectorAll(`[data-mid="m5"] [aria-label="${t("chat.messageActions")}"]`).length).toBeGreaterThan(0);
  });

  it("shows a reaction made on the phone on its bubble's corner", async () => {
    const answer = messages.find((candidate) => candidate.id === "m5")!;
    await rowRendersAfter((current) => reducer(current, {
      type: "messagePatched", threadId: "pepper-thread", message: { ...answer, reactions: [{ emoji: "👍", by: "user" }, { emoji: "👍", by: "pepper" }] },
    }));
    const pill = document.querySelector<HTMLButtonElement>('[data-mid="m5"] [data-testid="reaction-pills"] button')!;
    expect(pill.textContent).toBe("👍2");
    expect(pill.getAttribute("aria-pressed")).toBe("true");
    expect(pill.getAttribute("aria-label")).toBe(t("chat.reaction.by", { names: `${t("chat.reaction.you")} and pepper`, emoji: "👍" }));
    expect(document.querySelectorAll('[data-mid="m3"] [data-testid="reaction-pills"]')).toHaveLength(0);
  });

  it("puts a dog's tapback on the top corner of the person's bubble, with no extra row", async () => {
    const ask = messages.find((candidate) => candidate.id === "m3")!;
    await rowRendersAfter((current) => reducer(current, {
      type: "messagePatched", threadId: "pepper-thread", message: { ...ask, reactions: [{ emoji: "👍", by: "pepper" }] },
    }));
    const tapback = document.querySelector<HTMLElement>('[data-mid="m3"] [data-testid="reaction-pills"]')!;
    expect(tapback.dataset.corner).toBe("top-left");
    expect(tapback.className).toMatch(/\babsolute\b/);
    expect(tapback.parentElement?.hasAttribute("data-chat-bubble")).toBe(true);
    expect(tapback.parentElement?.className).toMatch(/\brelative\b/);
    expect(tapback.querySelector("button")!.textContent).toBe("👍");
    expect(tapback.querySelector("button")!.getAttribute("aria-label")).toBe(t("chat.reaction.by", { names: "pepper", emoji: "👍" }));
    expect(document.querySelector('[data-mid="m5"] [data-testid="reaction-pills"]')?.getAttribute("data-corner")).toBe("top-right");
    await rowRendersAfter((current) => reducer(current, { type: "messagePatched", threadId: "pepper-thread", message: ask }));
  });

  it("reacts from the picker and posts the reaction to the home", async () => {
    const fetch = vi.fn(() => new Promise(() => {}));
    vi.stubGlobal("fetch", fetch);
    dispatch.mockClear();
    flushSync(() => document.querySelector<HTMLButtonElement>(`[data-mid="m3"] [aria-label="${t("chat.reaction.open")}"]`)!.click());
    const picker = document.querySelector('[data-testid="reaction-picker"]')!;
    expect([...picker.querySelectorAll("button")].map((button) => button.textContent || button.getAttribute("aria-label")))
      .toEqual(["👍", "👎", "❤️", "😂", "🎉", t("chat.reaction.more")]);
    flushSync(() => picker.querySelector<HTMLButtonElement>(`[aria-label="${t("chat.reaction.add", { emoji: "🎉" })}"]`)!.click());
    expect(dispatch).toHaveBeenCalledWith({ type: "reactionsSet", threadId: "pepper-thread", messageId: "m3", reactions: [{ emoji: "🎉", by: "user" }] });
    expect(fetch).toHaveBeenCalledWith("/api/threads/pepper-thread/messages/m3/reactions", expect.objectContaining({ method: "POST", body: JSON.stringify({ emoji: "🎉" }) }));
  });

  it("searches the full emoji list from More", async () => {
    flushSync(() => document.querySelector<HTMLButtonElement>(`[data-mid="m3"] [aria-label="${t("chat.reaction.open")}"]`)!.click());
    const picker = () => document.querySelector('[data-testid="reaction-picker"]:not([aria-hidden])')!;
    flushSync(() => picker().querySelector<HTMLButtonElement>(`[aria-label="${t("chat.reaction.more")}"]`)!.click());
    const search = picker().querySelector<HTMLInputElement>("input")!;
    expect(document.activeElement).toBe(search);
    const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    flushSync(() => {
      setValue.call(search, "rocket");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect([...picker().querySelectorAll('[role="group"] button')].map((button) => button.textContent)).toEqual(["🚀"]);
  });

  it("lets a Cloud guest see reactions in a chat that is not theirs, but not add or change one", async () => {
    guest.canWrite = false;
    try {
      await draw();
      expect(document.querySelectorAll(`[data-mid] [aria-label="${t("chat.reaction.open")}"]`)).toHaveLength(0);
      const pill = document.querySelector<HTMLButtonElement>('[data-mid="m5"] [data-testid="reaction-pills"] button')!;
      expect(pill.textContent).toBe("👍2");
      expect(pill.disabled).toBe(true);
      const fetch = vi.fn(() => new Promise(() => {}));
      vi.stubGlobal("fetch", fetch);
      dispatch.mockClear();
      flushSync(() => pill.click());
      expect(dispatch).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      guest.canWrite = true;
      await draw();
    }
  });

});
