import { afterEach, describe, expect, it, vi } from "vitest";

import {
  api,
  ApiError,
  CLOUD_LINK_SETTINGS,
  LENDING_SETTINGS,
  configStatusFromFrame,
  currentTaskBot,
  initialState,
  liveCallFromFrame,
  loadSnapshotBoundary,
  bannerReplyAction,
  openNotificationTarget,
  persistBotUpdate,
  persistTaskApproval,
  pinBotThreadAction,
  reducer,
  requestConfirmedBotDeletion,
  runtimeFrameAction,
  visibleMessages,
  visibleNotificationThread,
  type AppState,
  type Bot,
  type BotAnnouncement,
  type ConfigStatusFrame,
  type Group,
  type Message,
  type Action,
} from "./store";
import { transcriptLookups } from "@/lib/transcript-derivations";
import { openLiveEvents, type LiveEventSourceLike, type LiveEventsPlatform } from "../lib/live-events";
import type { ModelVariantState, RuntimeEvent } from "../../shared/runtime-events";
import type { ConnectorToolGrant } from "../../shared/wire";
import type { RoutineRun } from "../lib/routines";

describe("api refusals", () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it("keep the refusal's body for callers that read more than the sentence", async () => {
    const refusal = { error: "Morgan has more than 30 skills. Choose fewer skills and try again.", choices: { skills: ["a", "b"] } };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify(refusal), { status: 400 })));
    const error = await api("/api/teams/export", { method: "POST", body: "{}" }).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ message: refusal.error, status: 400, body: refusal });
  });
});

describe("partial profile save responses", () => {
  it.each([true, false])("preserves independently saved fields with about-me response first: %s", aboutFirst => {
    const config = { ...initialState.config, profile: { name: "Old", email: "old@example.invalid", aboutMe: "Old biography" } } as NonNullable<AppState["config"]>;
    const about: Action = { type: "profileSaved", profile: { aboutMe: "New biography" } };
    const identity: Action = { type: "profileSaved", profile: { name: "New", email: "new@example.invalid" } };
    const first = reducer({ ...initialState, config }, aboutFirst ? about : identity);
    const last = reducer(first, aboutFirst ? identity : about);
    expect(last.config?.profile).toEqual({ name: "New", email: "new@example.invalid", aboutMe: "New biography" });
    expect(reducer(last, { type: "profileSaved", profile: { aboutMe: "" } }).config?.profile)
      .toEqual({ name: "New", email: "new@example.invalid", aboutMe: "" });
  });
});

describe("composer thread approval persistence", () => {
  it.each(["ask", "edits", "auto", "full", "custom"] as const)("saves %s through the scoped bridge and returns its committed state", async mode => {
    const bot = { id: "bot", approvalMode: "ask", tasks: [{ threadId: "thread", approvalMode: mode }] } as BotAnnouncement;
    const bridge = { setMode: vi.fn().mockResolvedValue(bot) };
    const request = vi.fn();
    expect(await persistTaskApproval("bot", "thread", { approvalMode: mode, confirmFullAccess: true }, bridge, request)).toBe(bot);
    expect(bridge.setMode).toHaveBeenCalledExactlyOnceWith("bot", mode, { threadId: "thread", threadOnly: true, acknowledgeLocalAuto: false });
    expect(request).not.toHaveBeenCalled();
  });
  it("never falls back to HTTP for Full or Custom, or grants Full without confirmation", async () => {
    const request = vi.fn(), bridge = { setMode: vi.fn() };
    await expect(persistTaskApproval("bot", "thread", { approvalMode: "full" }, bridge, request)).rejects.toThrow("Confirm Full");
    for (const mode of ["full", "custom"] as const) await expect(persistTaskApproval("bot", "thread", { approvalMode: mode, confirmFullAccess: true }, undefined, request)).rejects.toThrow("packaged desktop");
    expect(request).not.toHaveBeenCalled(); expect(bridge.setMode).not.toHaveBeenCalled();
  });
  it("does not send local confirmation metadata over HTTP and propagates failed grants", async () => {
    const request = vi.fn().mockResolvedValue({ bot: { id: "bot" } });
    await persistTaskApproval("bot", "thread", { approvalMode: "ask", confirmFullAccess: true }, undefined, request);
    expect(JSON.parse(request.mock.calls[0][1].body)).toEqual({ approvalMode: "ask" });
    await expect(persistTaskApproval("bot", "thread", { approvalMode: "full", confirmFullAccess: true }, { setMode: vi.fn().mockRejectedValue(new Error("gone")) }, request)).rejects.toThrow("gone");
  });
});

describe("independent bot threads", () => {
  const bot: Bot = {
    id: "thread-bot", threadId: "first", name: "Dog", title: "Helper", description: "",
    notifications: true, color: "green", unread: true, busy: true, activity: "waiting-on-you",
    modelSelection: { instanceId: "default", model: "default-model" }, approvalMode: "ask", alwaysAllow: [],
    messages: [{ id: "first-message", role: "user", kind: "text", text: "First conversation", at: 1 }],
    activeLeafId: "first-message",
    tasks: [
      { threadId: "first", title: "First", createdAt: 1, activity: "idle", busy: false, unread: false,
        modelSelection: { instanceId: "codex", model: "thread-model", effort: "high" }, approvalMode: "auto", alwaysAllow: ["Read"] },
      { threadId: "second", title: "Second", createdAt: 2, activity: "waiting-on-you", busy: true, unread: true,
        modelSelection: { instanceId: "claude", model: "other-model" }, approvalMode: "ask", turnStartedAt: 5_000 },
    ],
  };
  const start = () => ({ ...initialState, bots: [bot], selectedId: bot.id });

  it("keeps the profile aggregate while projecting the selected thread's model, permissions and idle composer", () => {
    const current = currentTaskBot(bot);
    expect(current).toMatchObject({ busy: false, activity: "idle", unread: false, approvalMode: "auto", alwaysAllow: ["Read"] });
    expect(current.modelSelection).toEqual(bot.tasks?.[0]?.modelSelection);
    expect(bot.busy).toBe(true);
    expect(currentTaskBot(bot, "second")).toMatchObject({ busy: true, activity: "waiting-on-you", approvalMode: "ask", turnStartedAt: 5_000 });
    expect(currentTaskBot(bot).turnStartedAt).toBeNull();
    expect(currentTaskBot({ ...bot, tasks: [{ threadId: "first", title: "Legacy", createdAt: 1 }] }).turnStartedAt).toBeNull();
    expect(currentTaskBot({ ...bot, tasks: [{ threadId: "first", title: "Legacy", createdAt: 1 }] }).modelSelection).toEqual(bot.modelSelection);
  });

  it("brings the open chat's plan to the view from a bot frame, and no other chat's", () => {
    const plan = { items: [{ text: "Fix the login", status: "in_progress" as const }], updatedAt: 9 };
    const framed = { ...bot, plan: { items: [{ text: "Main chat work", status: "pending" as const }], updatedAt: 1 },
      tasks: bot.tasks!.map((task) => task.threadId === "second" ? { ...task, plan } : task) };
    const state = reducer(start(), { type: "botPatched", bot: framed });
    const shown = state.bots.find((candidate) => candidate.id === bot.id)!;
    expect(currentTaskBot(shown, "second").plan).toEqual(plan);
    expect(currentTaskBot(shown, "first").plan).toBeUndefined();
  });

  it("drops a chat's plan when a later frame says it has none", () => {
    const plan = { items: [{ text: "Fix the login", status: "done" as const }], updatedAt: 9 };
    const withPlan = reducer(start(), { type: "botPatched", bot: { ...bot, plan, tasks: bot.tasks!.map((task) => ({ ...task, plan })) } });
    const cleared = reducer(withPlan, { type: "botPatched", bot: { ...bot, plan: null, tasks: bot.tasks!.map((task) => ({ ...task, plan: null })) } });
    const shown = cleared.bots.find((candidate) => candidate.id === bot.id)!;
    expect(shown.plan).toBeNull();
    expect(currentTaskBot(shown, "second").plan).toBeNull();
  });

  it("edits only the pinned thread model and approval defaults", () => {
    const modelSelection = { instanceId: "codex", model: "new-model" };
    const modeled = reducer(start(), { type: "setModel", botId: bot.id, threadId: "first", selection: modelSelection });
    const updated = reducer(modeled, { type: "updateTask", botId: bot.id, threadId: "first", patch: { approvalMode: "ask" } });
    expect(updated.bots[0]?.modelSelection).toEqual(bot.modelSelection);
    expect(updated.bots[0]?.tasks?.[0]).toMatchObject({ modelSelection, approvalMode: "ask" });
    expect(updated.bots[0]?.tasks?.[1]).toEqual(bot.tasks?.[1]);
  });

  it("does not persist request-only model scope on a task", () => {
    const updated = reducer(start(), { type: "updateTask", botId: bot.id, threadId: "first", patch: { modelSelection: bot.modelSelection, updateBotDefault: true } });
    expect(updated.bots[0]?.tasks?.[0]).not.toHaveProperty("updateBotDefault");
    expect(updated.bots[0]?.tasks?.[1]).toEqual(bot.tasks?.[1]);
  });

  it("pins send, stop, edit, approval and queued-message actions before navigation", () => {
    const actions: Action[] = [
      { type: "send", botId: bot.id, text: "Go" }, { type: "interrupt", botId: bot.id },
      { type: "editMessage", botId: bot.id, messageId: "first-message", text: "Changed" },
      { type: "answerCard", botId: bot.id, messageId: "approval", answer: "Allow" },
      { type: "dismissCard", botId: bot.id, messageId: "approval" },
      { type: "cancelQueued", botId: bot.id, queueId: "queued" },
    ];
    for (const action of actions) expect(pinBotThreadAction(action, [bot])).toMatchObject({ threadId: "first" });
    const pinned: Action = { type: "send", botId: bot.id, text: "Background", threadId: "second" };
    expect(pinBotThreadAction(pinned, [bot])).toBe(pinned);
  });

  it("keeps background bot frames from switching the visible transcript or clearing unread", () => {
    const patched = reducer(start(), { type: "botPatched", bot: { ...bot, threadId: "second", messages: [], activeLeafId: "other" } });
    expect(patched.bots[0]?.threadId).toBe("first");
    expect(patched.bots[0]?.messages).toEqual(bot.messages);
    expect(patched.bots[0]?.activeLeafId).toBe("first-message");
    const read = reducer(patched, { type: "select", id: bot.id });
    expect(read.bots[0]?.unread).toBe(true);
    expect(read.bots[0]?.tasks?.[1]?.unread).toBe(true);
  });

  it("drops deleted-thread approvals before a slim deletion frame is followed by its transcript", () => {
    const approval: Message = { id: "old-approval", role: "bot", kind: "options", at: 2,
      card: { title: "Enable skill?", subtitle: "Review this skill", options: ["Enable", "Deny"],
        requestId: "old-request", tool: "stage_skill" } };
    let state: ReturnType<typeof reducer> = { ...start(), bots: [{ ...bot, messages: [approval], activeLeafId: approval.id }] };
    const { messages: _messages, ...slim } = bot;
    const deletion = { ...slim, threadId: "second", activeLeafId: "replacement", tasks: bot.tasks!.slice(1) };
    state = reducer(state, { type: "botPatched", bot: deletion });
    expect(state.bots[0]?.threadId).toBe("second");
    expect(state.bots[0]?.messages).toEqual([]);
    expect(state.bots[0]?.activeLeafId).toBeNull();
    expect(state.bots[0]?.awaitingThreadSnapshot).toBe(true);
    const replacement: Message = { id: "replacement", role: "user", kind: "text", text: "Keep this conversation", at: 3 };
    const response = { ...deletion, messages: [replacement] };
    state = reducer(state, { type: "botPatched", bot: response });
    expect(state.bots[0]?.messages).toEqual([replacement]);
    expect(state.bots[0]?.activeLeafId).toBe(replacement.id);
    expect(state.bots[0]?.awaitingThreadSnapshot).toBe(false);
    const edited = { ...replacement, text: "Newer state" };
    state = reducer(state, { type: "messagePatched", threadId: "second", message: edited });
    state = reducer(state, { type: "botPatched", bot: response });
    expect(state.bots[0]?.messages).toEqual([edited]);
  });

  it("replays replacement-thread events received between deletion and the replacement snapshot", () => {
    const { messages: _messages, ...slim } = bot;
    const deletion = { ...slim, threadId: "second", activeLeafId: null, tasks: bot.tasks!.slice(1) };
    let state = reducer(start(), { type: "botPatched", bot: deletion });
    const reply: Message = { id: "second-reply", role: "bot", kind: "text", text: "Still working", at: 3, parentId: null };
    state = reducer(state, { type: "messageAdded", threadId: "second", message: reply });
    state = reducer(state, { type: "botPatched", bot: { ...deletion, messages: [] } });
    expect(state.bots[0]?.messages).toEqual([reply]);
    expect(state.bots[0]?.activeLeafId).toBe(reply.id);
    expect(state.backgroundThreadEvents.second).toBeUndefined();
  });

  it("switches atomically when a deletion's full snapshot arrives first", () => {
    const full = { ...bot, threadId: "second", activeLeafId: null, tasks: bot.tasks!.slice(1), messages: [] };
    let state = reducer(start(), { type: "botPatched", bot: full });
    const { messages: _messages, ...slim } = full;
    state = reducer(state, { type: "botPatched", bot: slim });
    expect(state.bots[0]).toMatchObject({ threadId: "second", messages: [], activeLeafId: null, awaitingThreadSnapshot: false });
  });

  it.each(["slim-first", "full-first"])("replaces the only worked thread with an empty task (%s)", (order) => {
    const onlyThread = { ...bot, busy: false, activity: "idle" as const, unread: false, tasks: bot.tasks!.slice(0, 1) };
    const otherBot = { ...bot, id: "other-bot", threadId: "other-thread", tasks: [{ threadId: "other-thread", title: "Keep this task", createdAt: 1 }] };
    const replacement = { threadId: "fresh-thread", title: "New task", createdAt: 3, busy: false, activity: "idle" as const, unread: false };
    const full = { ...onlyThread, threadId: replacement.threadId, tasks: [replacement], messages: [], activeLeafId: null };
    const { messages: _messages, ...slim } = full;
    let state: ReturnType<typeof reducer> = { ...start(), bots: [onlyThread, otherBot] };
    state = reducer(state, { type: "botPatched", bot: order === "slim-first" ? slim : full });
    expect(state.bots[0]).toMatchObject({ threadId: replacement.threadId, tasks: [replacement], messages: [], activeLeafId: null });
    expect(Boolean(state.bots[0]?.awaitingThreadSnapshot)).toBe(order === "slim-first");
    state = reducer(state, { type: "botPatched", bot: order === "slim-first" ? full : slim });
    expect(state.bots[0]).toMatchObject({ threadId: replacement.threadId, tasks: [replacement], messages: [], activeLeafId: null, awaitingThreadSnapshot: false });
    expect(state.selectedId).toBe(bot.id);
    expect(state.bots[1]).toBe(otherBot);
    expect(reducer(state, { type: "messageAdded", threadId: onlyThread.threadId, message: onlyThread.messages[0]! })).toBe(state);
  });

  it("does not replay old background approvals over the replacement snapshot", () => {
    const stale: Message = { id: "approval", role: "bot", kind: "options", at: 2,
      card: { title: "Review", subtitle: "Old state", options: ["Enable", "Deny"], requestId: "request", tool: "stage_skill" } };
    const settled = { ...stale, card: { ...stale.card!, answered: "deny", dismissed: true } };
    const full = { ...bot, threadId: "second", activeLeafId: stale.id, tasks: bot.tasks!.slice(1), messages: [settled] };
    const before = { ...start(), backgroundThreadEvents: { second: [{ type: "messagePatched" as const, threadId: "second", message: stale }] } };
    const state = reducer(before, { type: "botPatched", bot: full });
    expect(state.bots[0]?.messages).toEqual([settled]);
    expect(state.backgroundThreadEvents.second).toBeUndefined();
  });

  it("does not undo navigation when a deleted thread's replacement snapshot arrives late", () => {
    const third = { threadId: "third", title: "Third", createdAt: 3 };
    const { messages: _messages, ...slim } = bot;
    const deletion = { ...slim, threadId: "second", activeLeafId: null, tasks: [...bot.tasks!.slice(1), third] };
    let state = reducer(start(), { type: "botPatched", bot: deletion });
    state = reducer(state, { type: "taskSwitched", bot: { ...deletion, threadId: "third", messages: [] } });
    state = reducer(state, { type: "botPatched", bot: { ...deletion, messages: bot.messages } });
    expect(state.bots[0]).toMatchObject({ threadId: "third", messages: [], awaitingThreadSnapshot: false });
  });

  it("folds background messages racing a switch snapshot without changing the original conversation", () => {
    let state = start();
    const reply: Message = { id: "second-reply", role: "bot", kind: "text", text: "Second answer", at: 3, parentId: null };
    state = reducer(state, { type: "messageAdded", threadId: "second", message: reply });
    expect(state.bots[0]?.messages).toEqual(bot.messages);
    state = reducer(state, { type: "taskSwitched", bot: { ...bot, threadId: "second", messages: [], activeLeafId: null } });
    expect(state.bots[0]?.messages).toEqual([reply]);
    expect(state.bots[0]?.activeLeafId).toBe(reply.id);
    expect(state.backgroundThreadEvents.second).toBeUndefined();
    expect(currentTaskBot(state.bots[0]!).modelSelection.model).toBe("other-model");
  });

  it("cancels only the pinned queue", () => {
    const queued = { ...start(), pendingQueued: { first: [{ queueId: "one", text: "First" }], second: [{ queueId: "two", text: "Second" }] } };
    const cancelled = reducer(queued, { type: "cancelQueued", botId: bot.id, threadId: "second", queueId: "two" });
    expect(cancelled.pendingQueued.first).toEqual(queued.pendingQueued.first);
    expect(cancelled.pendingQueued.second).toBeUndefined();
  });

  it("moves or ungroups a busy thread without changing its model, state, or selected conversation", () => {
    const grouped = reducer(start(), { type: "updateTask", botId: bot.id, threadId: "second", patch: { projectId: "work" } });
    expect(grouped.bots[0]?.tasks?.[1]).toEqual({ ...bot.tasks?.[1], projectId: "work" });
    expect(grouped.bots[0]?.threadId).toBe("first");
    expect(grouped.bots[0]?.messages).toEqual(bot.messages);
    const ungrouped = reducer(grouped, { type: "updateTask", botId: bot.id, threadId: "second", patch: { projectId: null } });
    expect(ungrouped.bots[0]?.tasks?.[1]).toEqual({ ...bot.tasks?.[1], projectId: undefined });
    expect(ungrouped.bots[0]?.tasks?.[0]).toEqual(bot.tasks?.[0]);
  });

  it("drops the machine's mark the moment the person pins or unpins a thread's place", () => {
    const autoPinned = { ...start(), bots: [{ ...bot, tasks: bot.tasks?.map((task) =>
      task.threadId === "first" ? { ...task, surface: "browser" as const, surfaceAuto: true as const } : task) }] };
    const pinned = reducer(autoPinned, { type: "updateTask", botId: bot.id, threadId: "first", patch: { surface: "cloud" } });
    expect(pinned.bots[0]?.tasks?.[0]?.surface).toBe("cloud");
    expect(pinned.bots[0]?.tasks?.[0]?.surfaceAuto).toBeUndefined();
    const unpinned = reducer(autoPinned, { type: "updateTask", botId: bot.id, threadId: "first", patch: { surface: null } });
    expect(unpinned.bots[0]?.tasks?.[0]?.surface).toBeUndefined();
    expect(unpinned.bots[0]?.tasks?.[0]?.surfaceAuto).toBeUndefined();
    const listPinned = reducer(autoPinned, { type: "updateTask", botId: bot.id, threadId: "first", patch: { pinned: true } });
    expect(listPinned.bots[0]?.tasks?.[0]).toMatchObject({ surface: "browser", surfaceAuto: true });
  });
});

describe("keyboard shortcuts dialog state", () => {
  it("opens and closes without replacing bot settings navigation", () => {
    expect(initialState.shortcutsOpen).toBe(false);
    expect(initialState.botSettingsSection).toBe("overview");
    expect(initialState.botSettingsExpandAccordion).toBe(false);
    const state = { ...initialState, botSettingsSection: "soul" as const };
    const opened = reducer(state, { type: "toggleShortcuts", open: true });
    expect(opened.shortcutsOpen).toBe(true);
    expect(opened.botSettingsSection).toBe("soul");
    const closed = reducer(opened, { type: "toggleShortcuts" });
    expect(closed.shortcutsOpen).toBe(false);
    expect(closed.botSettingsSection).toBe("soul");
  });
});

describe("Settings opened by the Cloud link", () => {
  it("opens Settings on General, where the accounts are", () => {
    const opened = reducer(initialState, CLOUD_LINK_SETTINGS);
    expect(opened).toMatchObject({ appSettingsOpen: true, appSettingsSection: "general" });
    expect(reducer(opened, { type: "toggleAppSettings", open: false })).toMatchObject({ appSettingsOpen: false, appSettingsSection: "general" });
    expect(reducer({ ...opened, appSettingsSection: "computer" }, { type: "toggleAppSettings", open: true }).appSettingsSection).toBe("computer");
  });
  it("opens the lending switch on Computer, from the menu-bar item in either window", () => {
    expect(reducer(initialState, LENDING_SETTINGS)).toMatchObject({ appSettingsOpen: true, appSettingsSection: "computer" });
  });
});

describe("connector grants persistence", () => {
  const announcement = () => ({
    id: "bot-1",
    threadId: "thread-1",
    name: "Dog",
    title: "Helper",
    description: "",
    notifications: true,
    color: "green" as const,
    unread: false,
    modelSelection: { instanceId: "codex", model: "gpt-5.6-sol" },
    approvalMode: "ask" as const,
  });

  it("PATCHes the exact explicit tool set the editor saved", async () => {
    const request = vi.fn(async (_path: string, _init?: RequestInit) => ({ bot: announcement() }));
    const grants: Record<string, ConnectorToolGrant> = {
      gmail: { tools: ["GMAIL_FETCH_EMAILS", "GMAIL_SEND_EMAIL"] },
      slack: { tools: "*" },
    };
    await persistBotUpdate("bot-1", { connectorTools: grants }, new AbortController().signal, request);
    expect(JSON.parse(String(request.mock.calls[0]?.[1]?.body))).toEqual({ connectorTools: grants });
  });

  it("sends null to drop the record and return to the legacy boolean", async () => {
    const request = vi.fn(async (_path: string, _init?: RequestInit) => ({ bot: announcement() }));
    await persistBotUpdate("bot-1", { connectorTools: null }, new AbortController().signal, request);
    expect(JSON.parse(String(request.mock.calls[0]?.[1]?.body))).toEqual({ connectorTools: null });
  });
});

describe("trusted approval-mode persistence", () => {
  const announcement = (approvalMode: Bot["approvalMode"] = "ask") => ({
    id: "bot-1",
    threadId: "thread-1",
    name: "Dog",
    title: "Helper",
    description: "",
    notifications: true,
    color: "green" as const,
    unread: false,
    modelSelection: { instanceId: "codex", model: "gpt-5.6-sol" },
    approvalMode,
  });

  it("commits ordinary edits before granting Full through the private bridge", async () => {
    const order: string[] = [];
    const request = vi.fn(async (_path: string, _init?: RequestInit) => {
      order.push("http");
      return { bot: announcement("ask") };
    });
    const setMode = vi.fn(async () => {
      order.push("private");
      return announcement("full");
    });

    await expect(persistBotUpdate(
      "bot-1",
      { approvalMode: "full", confirmFullAccess: true, title: "Ops" },
      new AbortController().signal,
      request,
      { setMode },
    )).resolves.toMatchObject({ approvalMode: "full" });

    expect(order).toEqual(["http", "private"]);
    expect(JSON.parse(String(request.mock.calls[0]?.[1]?.body))).toEqual({ title: "Ops" });
    expect(setMode).toHaveBeenCalledWith("bot-1", "full", { acknowledgeLocalAuto: false });
  });

  it("passes all-threads scope only through the private grant", async () => {
    const request = vi.fn(async (_path: string, _init?: RequestInit) => ({ bot: announcement("ask") }));
    const setMode = vi.fn(async () => announcement("full"));
    await persistBotUpdate("bot-1", { approvalMode: "full", confirmFullAccess: true, applyToAllThreads: true, title: "Chief" },
      new AbortController().signal, request, { setMode });
    expect(JSON.parse(String(request.mock.calls[0]?.[1]?.body))).toEqual({ title: "Chief" });
    expect(setMode).toHaveBeenCalledWith("bot-1", "full", { acknowledgeLocalAuto: false, allThreads: true });
  });

  it("never sends a Full confirmation over HTTP after a rapid switch back to Ask", async () => {
    const request = vi.fn(async (_path: string, _init?: RequestInit) => ({ bot: announcement("ask") }));
    await persistBotUpdate(
      "bot-1",
      { approvalMode: "ask", confirmFullAccess: true, applyToAllThreads: true },
      new AbortController().signal,
      request,
    );
    expect(JSON.parse(String(request.mock.calls[0]?.[1]?.body))).toEqual({ approvalMode: "ask" });
  });

  it("fails closed when trusted modes have no packaged desktop bridge", async () => {
    const request = vi.fn(async (_path: string, _init?: RequestInit) => ({ bot: announcement("ask") }));
    await expect(persistBotUpdate(
      "bot-1",
      { approvalMode: "custom" },
      new AbortController().signal,
      request,
      undefined,
    )).rejects.toThrow("packaged desktop app");
    expect(request).not.toHaveBeenCalled();
  });

  it("uses the private bridge to leave Custom instead of the bot-callable HTTP API", async () => {
    const request = vi.fn(async (_path: string, _init?: RequestInit) => ({ bot: announcement("custom") }));
    const setMode = vi.fn(async () => announcement("ask"));

    await expect(persistBotUpdate(
      "bot-1",
      { approvalMode: "ask" },
      new AbortController().signal,
      request,
      { setMode },
      announcement("custom"),
    )).resolves.toMatchObject({ approvalMode: "ask" });

    expect(request).not.toHaveBeenCalled();
    expect(setMode).toHaveBeenCalledWith("bot-1", "ask", { acknowledgeLocalAuto: false });
  });

  it("revokes a trusted mode that completes after its save was cancelled", async () => {
    let finishFull!: (bot: BotAnnouncement) => void;
    const lateFull = new Promise<BotAnnouncement>((resolve) => {
      finishFull = resolve;
    });
    const calls: string[] = [];
    const setMode = vi.fn(async (_botId: string, mode: "ask" | "auto" | "full" | "custom") => {
      calls.push(mode);
      return mode === "full" ? lateFull : announcement(mode);
    });
    const controller = new AbortController();
    const pending = persistBotUpdate(
      "bot-1",
      { approvalMode: "full", confirmFullAccess: true },
      controller.signal,
      vi.fn(),
      { setMode },
      announcement("ask"),
    );
    await Promise.resolve();

    controller.abort();
    finishFull(announcement("full"));

    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(calls).toEqual(["full", "ask"]);
  });

  it("revokes a late Custom-to-Full grant when a newer save supersedes it", async () => {
    let finishFull!: (bot: BotAnnouncement) => void;
    const lateFull = new Promise<BotAnnouncement>((resolve) => {
      finishFull = resolve;
    });
    const calls: string[] = [];
    const setMode = vi.fn(async (_botId: string, mode: "ask" | "auto" | "full" | "custom") => {
      calls.push(mode);
      return mode === "full" ? lateFull : announcement(mode);
    });
    const controller = new AbortController();
    const pending = persistBotUpdate(
      "bot-1",
      { approvalMode: "full", confirmFullAccess: true },
      controller.signal,
      vi.fn(),
      { setMode },
      announcement("custom"),
    );
    await Promise.resolve();

    controller.abort();
    finishFull(announcement("full"));

    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(calls).toEqual(["full", "ask"]);
  });

  it("leaves Custom before persisting a coalesced non-Codex model switch", async () => {
    const order: string[] = [];
    const request = vi.fn(async (_path: string, _init?: RequestInit) => {
      order.push("http");
      return {
        bot: {
          ...announcement("ask"),
          modelSelection: { instanceId: "gemini", model: "gemini-3.1-pro" },
        },
      };
    });
    const setMode = vi.fn(async () => {
      order.push("private");
      return announcement("ask");
    });

    await expect(persistBotUpdate(
      "bot-1",
      {
        approvalMode: "ask",
        modelSelection: { instanceId: "gemini", model: "gemini-3.1-pro" },
      },
      new AbortController().signal,
      request,
      { setMode },
      announcement("custom"),
    )).resolves.toMatchObject({
      approvalMode: "ask",
      modelSelection: { instanceId: "gemini", model: "gemini-3.1-pro" },
    });

    expect(order).toEqual(["private", "http"]);
    expect(JSON.parse(String(request.mock.calls[0]?.[1]?.body))).toEqual({
      modelSelection: { instanceId: "gemini", model: "gemini-3.1-pro" },
    });
    expect(setMode).toHaveBeenCalledWith("bot-1", "ask", { acknowledgeLocalAuto: false });
  });

  it("keeps local-computer consent on an ordinary PATCH coalesced with a private mode", async () => {
    const request = vi.fn(async (_path: string, _init?: RequestInit) => ({
      bot: { ...announcement("auto"), computer: "local" as const },
    }));
    const setMode = vi.fn(async () => announcement("full"));

    await persistBotUpdate(
      "bot-1",
      {
        computer: "local",
        acknowledgeLocalAuto: true,
        approvalMode: "full",
        confirmFullAccess: true,
      },
      new AbortController().signal,
      request,
      { setMode },
      announcement("auto"),
    );

    expect(JSON.parse(String(request.mock.calls[0]?.[1]?.body))).toEqual({
      computer: "local",
      acknowledgeLocalAuto: true,
    });
    expect(setMode).toHaveBeenCalledWith("bot-1", "full", { acknowledgeLocalAuto: true });
  });
});

describe("server-authoritative bot deletion", () => {
  const bot = {
    id: "bot-delete",
    threadId: "thread-delete",
    name: "Keeper",
    messages: [],
  } as never as Bot;

  const stateWithQueuedWork = () => reducer(
    reducer(initialState, { type: "botAdded", bot }),
    { type: "pendingQueued", threadId: bot.threadId, queueId: "queued-1", text: "keep this" },
  );

  it.each([409, 503])("keeps the bot, selection, and queued work when DELETE is rejected with %s", async (status) => {
    let state = stateWithQueuedWork();
    const cancel = vi.fn();

    await expect(requestConfirmedBotDeletion(
      bot.id,
      async () => { throw new Error(`${status} computer cleanup required`); },
      (botId) => {
        cancel(botId);
        state = reducer(state, { type: "deleteBot", botId });
      },
    )).rejects.toThrow(String(status));

    expect(cancel).not.toHaveBeenCalled();
    expect(state.selectedId).toBe(bot.id);
    expect(state.bots.map((candidate) => candidate.id)).toContain(bot.id);
    expect(state.pendingQueued[bot.threadId]).toEqual([
      { queueId: "queued-1", text: "keep this" },
    ]);
  });

  it("removes the bot only after DELETE succeeds", async () => {
    let state = stateWithQueuedWork();
    const cancel = vi.fn();
    const requestDelete = vi.fn(async () => ({ ok: true }));

    await requestConfirmedBotDeletion(bot.id, requestDelete, (botId) => {
      cancel(botId);
      state = reducer(state, { type: "deleteBot", botId });
    });

    expect(requestDelete).toHaveBeenCalledWith(bot.id);
    expect(cancel).toHaveBeenCalledWith(bot.id);
    expect(state.bots).toHaveLength(0);
  });

  it("coalesces repeated delete clicks while the server request is pending", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const requestDelete = vi.fn(async () => gate);
    const onConfirmed = vi.fn();

    const first = requestConfirmedBotDeletion(bot.id, requestDelete, onConfirmed);
    const second = requestConfirmedBotDeletion(bot.id, requestDelete, onConfirmed);
    expect(requestDelete).toHaveBeenCalledTimes(1);
    release();
    await Promise.all([first, second]);

    expect(onConfirmed).toHaveBeenCalledTimes(1);
    expect(onConfirmed).toHaveBeenCalledWith(bot.id);
  });

  it("keeps a visible pending marker until deletion settles or fails", () => {
    const state = stateWithQueuedWork();
    const pending = reducer(state, { type: "botDeletionPending", botId: bot.id, on: true });

    expect(pending.bots.map((candidate) => candidate.id)).toContain(bot.id);
    expect(pending.deletingBots).toEqual({ [bot.id]: true });

    const failed = reducer(pending, { type: "botDeletionPending", botId: bot.id, on: false });
    expect(failed.bots.map((candidate) => candidate.id)).toContain(bot.id);
    expect(failed.deletingBots).toEqual({});

    const removed = reducer(pending, { type: "deleteBot", botId: bot.id });
    expect(removed.bots).toHaveLength(0);
    expect(removed.deletingBots).toEqual({});
  });
});

type SnapshotFrame =
  | { kind: "hello"; resumed: boolean; cursor: string }
  | { kind: "message"; threadId: string; message: { id: string } };

class SnapshotEventSource implements LiveEventSourceLike {
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId?: string }) => void) | null = null;
  close = vi.fn();

  constructor(readonly url: string) {}

  message(frame: SnapshotFrame, lastEventId = "") {
    this.onmessage?.({ data: JSON.stringify(frame), lastEventId });
  }
}

describe("replacement snapshot boundary", () => {
  it("flushes bot frames without reconnecting when a peripheral snapshot fails", async () => {
    const sources: SnapshotEventSource[] = [];
    const applied: unknown[] = [];
    const pending: unknown[] = [];
    const scheduleRetry = vi.fn();
    let hydrated = false;
    const platform: LiveEventsPlatform = {
      createEventSource: (url) => {
        const source = new SnapshotEventSource(url);
        sources.push(source);
        return source;
      },
      isOnline: () => true,
      keepsLive: () => true,
      now: Date.now,
    };
    const stop = openLiveEvents(
      {
        onSnapshotRequired: async () => {
          const chatReady = await loadSnapshotBoundary(
            async () => {},
            [{ key: "helpers", load: async () => Promise.reject(new Error("helpers unavailable")) }],
            (part, error) => scheduleRetry(part.key, error),
          );
          if (chatReady) {
            hydrated = true;
            applied.push(...pending.splice(0));
          }
          return chatReady;
        },
        onFrame: (frame) => {
          if (hydrated) applied.push(frame);
          else pending.push(frame);
        },
        retryMinMs: 1,
        retryMaxMs: 1,
      },
      platform,
    );

    sources[0]!.message({ kind: "hello", resumed: false, cursor: "stream00:4" });
    sources[0]!.message(
      { kind: "message", threadId: "bot-thread", message: { id: "user-1" } },
      "stream00:5",
    );
    await vi.waitFor(() => expect(applied).toHaveLength(1));

    expect(applied).toEqual([
      { kind: "message", threadId: "bot-thread", message: { id: "user-1" } },
    ]);
    expect(scheduleRetry).toHaveBeenCalledWith("helpers", expect.any(Error));
    expect(sources).toHaveLength(1);
    expect(sources[0]!.close).not.toHaveBeenCalled();
    stop();
  });
});

describe("notification routing", () => {
  const bots = [{ id: "bot-1", threadId: "main-thread", tasks: [{ threadId: "detached-thread" }] }];
  const groups = [{
    id: "room-1",
    threadId: "room-thread",
    tasks: [
      { threadId: "room-thread", title: "Current", createdAt: 1 },
      { threadId: "older-room-thread", title: "Older", createdAt: 0 },
    ],
  }];

  it("opens the dog's one conversation for a notification from an old extra task, never a task switch", () => {
    const dispatch = vi.fn();

    openNotificationTarget(dispatch, { botId: "bot-1", threadId: "detached-thread" }, { bots, groups });

    expect(dispatch.mock.calls.map(([action]) => action)).toEqual([{ type: "select", id: "bot-1" }]);
  });

  it("opens the room when the thread is a group's — never a bot task switch that would 404", () => {
    const dispatch = vi.fn();

    openNotificationTarget(dispatch, { botId: "bot-1", threadId: "room-thread" }, { bots, groups });

    expect(dispatch.mock.calls.map(([action]) => action)).toEqual([{ type: "select", id: "room-1" }]);
  });

  it("opens the requesting conversation when a teammate's routine reports there", () => {
    const dispatch = vi.fn();
    openNotificationTarget(dispatch, { botId: "runner", threadId: "detached-thread" }, {
      bots: [...bots, { id: "runner", threadId: "runner-thread", tasks: [] }], groups,
    });
    expect(dispatch.mock.calls.map(([action]) => action)).toEqual([{ type: "select", id: "bot-1" }]);
  });

  it("opens the group chat's one conversation for an old extra group task", () => {
    const dispatch = vi.fn();

    openNotificationTarget(dispatch, { botId: "bot-1", threadId: "older-room-thread" }, { bots, groups });

    expect(dispatch.mock.calls.map(([action]) => action)).toEqual([{ type: "select", id: "room-1" }]);
  });

  it("lands on a plain bot select for a thread it cannot place, not an error", () => {
    const dispatch = vi.fn();

    openNotificationTarget(dispatch, { botId: "bot-1", threadId: "deleted-task-thread" }, { bots, groups });

    expect(dispatch.mock.calls.map(([action]) => action)).toEqual([{ type: "select", id: "bot-1" }]);
  });

  it("sends a banner Reply into the dog's one conversation with the banner's sendId", () => {
    expect(bannerReplyAction({ botId: "bot-1", threadId: "detached-thread", text: "  On it  ", sendId: "s-1" }, { bots, groups }))
      .toEqual({ type: "send", botId: "bot-1", text: "On it", sendId: "s-1" });
  });

  it("sends a banner Reply from a group chat to that group, by id or by thread", () => {
    expect(bannerReplyAction({ botId: "bot-1", threadId: "room-thread", groupId: "room-1", text: "Ship it", sendId: "s-2" }, { bots, groups }))
      .toEqual({ type: "sendGroup", groupId: "room-1", text: "Ship it", sendId: "s-2" });
    expect(bannerReplyAction({ botId: "bot-1", threadId: "older-room-thread", text: "Ship it", sendId: "s-3" }, { bots, groups }))
      .toEqual({ type: "sendGroup", groupId: "room-1", text: "Ship it", sendId: "s-3" });
  });

  it("drops a blank banner Reply or one for a dog that is gone", () => {
    expect(bannerReplyAction({ botId: "bot-1", threadId: "main-thread", text: "   ", sendId: "s-4" }, { bots, groups })).toBeNull();
    expect(bannerReplyAction({ botId: "gone", threadId: "gone-thread", text: "Hi", sendId: "s-5" }, { bots, groups })).toBeNull();
  });

  it("identifies only the exact chat thread currently on screen", () => {
    expect(visibleNotificationThread({
      selectedId: "bot-1",
      bots,
      groups,
    })).toBe("main-thread");
    expect(visibleNotificationThread({
      selectedId: "room-1",
      bots,
      groups,
    })).toBe("room-thread");
  });
});

describe("config status frames", () => {
  it("keeps each provider's own key flag through a live config update", () => {
    const status = configStatusFromFrame({
      openai: { configured: true },
      openrouter: { configured: false },
      anthropic: { configured: true, everyClaudeBot: false },
    } as ConfigStatusFrame);
    expect(status.openai).toEqual({ configured: true });
    expect(status.openrouter).toEqual({ configured: false });
    expect(status.anthropic).toEqual({ configured: true, everyClaudeBot: false });
  });

  it("keeps thread capacity and room timeout with the existing config fields", () => {
    expect(
      configStatusFromFrame({
        xai: { configured: true },
        composio: { configured: true, mode: "managed" },
        box: { configured: false },
        vps: { configured: true, sshAlias: "homelab" },
        rooms: { turnTimeoutMinutes: 20 },
        mcp: { callTimeoutMinutes: 30 },
        threads: { maxConcurrentPerBot: 10 },
        localVm: { mode: "per-bot", maxInstances: 3 },
        opencodeGo: { configured: true },
        tts: { configured: true, ready: true, voice: "Ada" },
        profile: { name: "Ian", email: "ian@example.test" },
        features: { skillAuthoring: true },
      }),
    ).toEqual({
      xai: { configured: true },
      composio: { configured: true, mode: "managed" },
      box: { configured: false },
      vps: { configured: true, sshAlias: "homelab" },
      rooms: { turnTimeoutMinutes: 20 },
      mcp: { callTimeoutMinutes: 30 },
      threads: { maxConcurrentPerBot: 10 },
      localVm: { mode: "per-bot", maxInstances: 3 },
      opencodeGo: { configured: true },
      tts: { configured: true, ready: true, voice: "Ada" },
      profile: { name: "Ian", email: "ian@example.test" },
      features: { skillAuthoring: true },
    });
  });
});

describe("config status", () => {
  const config = configStatusFromFrame({
    composio: { configured: false },
    box: { configured: false },
    vps: { configured: false, sshAlias: "" },
    rooms: { turnTimeoutMinutes: 5 },
    mcp: { callTimeoutMinutes: 10 },
    localVm: { mode: "shared", maxInstances: 2 },
    features: { skillAuthoring: true },
  });

  it("replaces the config without moving the person off their current conversation", () => {
    const onChat = { ...initialState, selectedId: "bot-1" };
    const next = reducer(onChat, {
      type: "configStatus",
      config: { ...config, features: { skillAuthoring: false } },
    });
    expect(next.selectedId).toBe("bot-1");
    expect(next.config?.features).toEqual({ skillAuthoring: false });
  });
});

describe("onboarding quiz", () => {
  const quizCard = {
    title: "What do you mostly want help with?",
    subtitle: "Pick whatever's closest; we can always expand from there.",
    options: ["Work & projects"],
  };
  const bot = {
    id: "echo",
    threadId: "t1",
    name: "Echo",
    title: "",
    description: "",
    notifications: true,
    color: "green",
    unread: false,
    modelSelection: { instanceId: "x", model: "y" },
    messages: [
      { id: "g", role: "bot", kind: "text", text: "Hey", at: 1 },
      { id: "q", role: "bot", kind: "options", card: quizCard, at: 2 },
    ],
    activeLeafId: "q",
  } satisfies Bot;

  it("hides the quiz as soon as the person sends a message", () => {
    const state = { ...initialState, bots: [bot], selectedId: bot.id };
    const next = reducer(state, { type: "send", botId: bot.id, text: "Hi bro" });
    expect(next.bots[0]?.messages.find((message) => message.id === "q")?.card?.dismissed).toBe(true);
  });

  it("leaves the morning note open when the person writes about it", () => {
    const note = { title: "Morning check", subtitle: "The routine “Digest” failed last time.", options: ["Not now"], morningNote: true as const };
    const noted: Bot = { ...bot, messages: [{ id: "n", role: "bot", kind: "options", card: note, at: 2 }], activeLeafId: "n" };
    const state = { ...initialState, bots: [noted], selectedId: bot.id };
    const next = reducer(state, { type: "send", botId: bot.id, text: "why did it fail?" });
    expect(next.bots[0]?.messages.find((message) => message.id === "n")?.card?.dismissed).toBeUndefined();
  });

  it("hides the quiz when they pick an option", () => {
    const state = { ...initialState, bots: [bot], selectedId: bot.id };
    const next = reducer(state, { type: "answerCard", botId: bot.id, messageId: "q", answer: "Work & projects" });
    const card = next.bots[0]?.messages.find((message) => message.id === "q")?.card;
    expect(card).toMatchObject({ pendingAnswer: "Work & projects" });
    expect(card?.answered).toBeUndefined();
    const received = reducer(next, { type: "cardAnswered", botId: bot.id, messageId: "q", answer: "Work & projects" });
    expect(received.bots[0]?.messages.find((message) => message.id === "q")?.card).toMatchObject({
      answered: "Work & projects",
      dismissed: true,
    });
  });

  it("leaves a live permission card in place", () => {
    const askBot: Bot = {
      ...bot,
      messages: [
        ...bot.messages,
        {
          id: "ask",
          role: "bot",
          kind: "options",
          card: {
            title: "Approval needed",
            subtitle: "rm",
            options: ["Allow", "Deny"],
            requestId: "r1",
            tool: "Bash",
          },
          at: 3,
        },
      ],
      activeLeafId: "ask",
    };
    const state = { ...initialState, bots: [askBot], selectedId: askBot.id };
    const next = reducer(state, { type: "send", botId: askBot.id, text: "ok" });
    expect(next.bots[0]?.messages.find((message) => message.id === "ask")?.card?.dismissed).toBeUndefined();
    expect(next.bots[0]?.messages.find((message) => message.id === "q")?.card?.dismissed).toBe(true);
  });
});

describe("optimistic sent messages", () => {
  const root: Message = { id: "root", role: "bot", kind: "text", text: "Ready", at: 1 };
  const bot: Bot = {
    id: "preview-bot",
    threadId: "preview-thread",
    name: "Preview",
    title: "",
    description: "",
    notifications: true,
    color: "purple",
    unread: false,
    modelSelection: { instanceId: "claude", model: "default" },
    messages: [root],
    activeLeafId: root.id,
  };

  it("shows a direct send immediately and replaces it with the canonical server message", () => {
    const sent = reducer(
      { ...initialState, bots: [bot] },
      {
        type: "send",
        botId: bot.id,
        threadId: bot.threadId,
        sendId: "send-preview",
        text: "look\n\n<attached-image path=\"/private/photo.png\" />",
      },
    );
    expect(sent.bots[0]?.messages.at(-1)).toMatchObject({
      id: "optimistic-send-preview",
      role: "user",
      sendId: "send-preview",
    });
    expect(sent.bots[0]?.activeLeafId).toBe("optimistic-send-preview");

    const canonical: Message = {
      id: "server-message",
      role: "user",
      kind: "text",
      text: "look\n\n<attached-image path=\"/private/photo.png\" />",
      at: 2,
      parentId: root.id,
      sendId: "send-preview",
    };
    const reconciled = reducer(sent, {
      type: "messageAdded",
      threadId: bot.threadId,
      message: canonical,
    });
    expect(reconciled.bots[0]?.messages).toEqual([root, canonical]);
    expect(reconciled.bots[0]?.activeLeafId).toBe(canonical.id);
  });

  it("removes only the optimistic row when a send queues or fails", () => {
    const sent = reducer(
      { ...initialState, bots: [bot] },
      { type: "send", botId: bot.id, sendId: "send-failed", text: "later" },
    );
    const removed = reducer(sent, {
      type: "optimisticMessageRemoved",
      threadId: bot.threadId,
      sendId: "send-failed",
    });
    expect(removed.bots[0]?.messages).toEqual([root]);
    expect(removed.bots[0]?.activeLeafId).toBe(root.id);
  });

  it("keeps showing the dog's messages after a send is queued", () => {
    const sent = reducer(
      { ...initialState, bots: [bot] },
      { type: "send", botId: bot.id, sendId: "send-queued", text: "and this" },
    );
    const first: Message = { id: "b1", role: "bot", kind: "text", text: "Looking", at: 2, parentId: root.id };
    const second: Message = { id: "b2", role: "bot", kind: "text", text: "Found it", at: 3, parentId: first.id };
    const working = [first, second].reduce(
      (current, message) => reducer(current, { type: "messageAdded", threadId: bot.threadId, message }),
      sent,
    );
    const queued = reducer(working, { type: "optimisticMessageRemoved", threadId: bot.threadId, sendId: "send-queued" });
    expect(queued.bots[0]?.activeLeafId).toBe(second.id);

    const third: Message = { id: "b3", role: "bot", kind: "text", text: "Done", at: 4, parentId: second.id };
    const done = reducer(queued, { type: "messageAdded", threadId: bot.threadId, message: third });
    expect(visibleMessages(done.bots[0]!).map((message) => message.id)).toEqual([root.id, first.id, second.id, third.id]);
  });

  it("follows a screenshot inserted mid-line while a send is queued", () => {
    const sent = reducer(
      { ...initialState, bots: [bot] },
      { type: "send", botId: bot.id, sendId: "send-shot", text: "and this" },
    );
    const step: Message = { id: "b1", role: "bot", kind: "text", text: "Looking", at: 2, parentId: root.id };
    const shot: Message = { id: "shot", role: "bot", kind: "screen", png: "x", at: 3, parentId: root.id };
    const arrived = reducer(
      reducer(sent, { type: "messageAdded", threadId: bot.threadId, message: step }),
      { type: "messageAdded", threadId: bot.threadId, message: shot },
    );
    const moved = reducer(arrived, { type: "messagePatched", threadId: bot.threadId, message: { ...step, parentId: shot.id } });
    const queued = reducer(moved, { type: "optimisticMessageRemoved", threadId: bot.threadId, sendId: "send-shot" });
    expect(visibleMessages(queued.bots[0]!).map((message) => message.id)).toEqual([root.id, shot.id, step.id]);
  });

  it("shows only the active leaf of a transcript that was branched before", () => {
    const question: Message = { id: "q1", role: "user", kind: "text", text: "first try", at: 2, parentId: root.id };
    const answer: Message = { id: "a1", role: "bot", kind: "text", text: "old answer", at: 3, parentId: question.id };
    const fork: Message = { id: "q2", role: "user", kind: "text", text: "second try", at: 4, parentId: root.id };
    const reply: Message = { id: "a2", role: "bot", kind: "text", text: "new answer", at: 5, parentId: fork.id };
    const branched = { ...bot, messages: [root, question, answer, fork, reply], activeLeafId: reply.id };
    expect(visibleMessages(branched).map((message) => message.text)).toEqual(["Ready", "second try", "new answer"]);
  });

  describe("edits", () => {
    const question: Message = { id: "q1", role: "user", kind: "text", text: "first try", at: 2, parentId: root.id };
    const answer: Message = { id: "a1", role: "bot", kind: "text", text: "old answer", at: 3, parentId: question.id };
    const conversation = (): AppState => ({
      ...initialState,
      bots: [{ ...bot, messages: [root, question, answer], activeLeafId: answer.id }],
    });

    it("swaps the edited question in immediately and hides the old answer", () => {
      const edited = reducer(conversation(), {
        type: "editMessage", botId: bot.id, threadId: bot.threadId, messageId: question.id, text: " second try ", sendId: "edit-1",
      });
      const visible = visibleMessages(edited.bots[0]!);
      expect(visible.map((message) => message.text)).toEqual(["Ready", "second try"]);
      expect(edited.bots[0]?.activeLeafId).toBe("optimistic-edit-1");
      expect(transcriptLookups(edited.bots[0]!.messages, visible).editVersions(question)?.map((message) => message.id)).toEqual([question.id, "optimistic-edit-1"]);
    });

    it("hands the swap to the server fork and keeps its reply visible", () => {
      const edited = reducer(conversation(), {
        type: "editMessage", botId: bot.id, threadId: bot.threadId, messageId: question.id, text: "second try", sendId: "edit-2",
      });
      const fork: Message = { id: "q2", role: "user", kind: "text", text: "second try", at: 4, parentId: root.id, sendId: "edit-2" };
      const reconciled = reducer(edited, { type: "messageAdded", threadId: bot.threadId, message: fork });
      const confirmed = reducer(reconciled, { type: "threadActive", threadId: bot.threadId, activeLeafId: fork.id });
      const reply: Message = { id: "a2", role: "bot", kind: "text", text: "new answer", at: 5, parentId: fork.id };
      const answered = reducer(confirmed, { type: "messageAdded", threadId: bot.threadId, message: reply });
      const late = reducer(answered, { type: "messageAdded", threadId: bot.threadId, message: fork });
      expect(visibleMessages(late.bots[0]!).map((message) => message.text)).toEqual(["Ready", "second try", "new answer"]);
      expect(late.bots[0]?.messages.some((message) => message.id.startsWith("optimistic-"))).toBe(false);
    });

    it.each([
      ["a routine's instructions sent again", { fromRoutine: true }, "first try", true],
      ["a Cloud home's saved routine line sent again", { ownersRoutine: true }, "first try", true],
      ["a routine's instructions rewritten by the person", { fromRoutine: true }, "second try", undefined],
      ["the person's own words sent again", {}, "first try", undefined],
    ])("marks the sending copy of %s only when it is still the routine's", (_case, mark, text, marked) => {
      const state = conversation();
      state.bots[0]!.messages = [root, { ...question, ...mark }, answer];
      const edited = reducer(state, { type: "editMessage", botId: bot.id, threadId: bot.threadId, messageId: question.id, text, sendId: "edit-4" });
      expect(visibleMessages(edited.bots[0]!).at(-1)?.fromRoutine).toBe(marked);
    });

    it("puts the old question and answer back when the edit fails", () => {
      const edited = reducer(conversation(), {
        type: "editMessage", botId: bot.id, threadId: bot.threadId, messageId: question.id, text: "second try", sendId: "edit-3",
      });
      const restored = reducer(edited, {
        type: "optimisticMessageRemoved", threadId: bot.threadId, sendId: "edit-3", restoreLeafId: answer.id,
      });
      expect(visibleMessages(restored.bots[0]!).map((message) => message.text)).toEqual(["Ready", "first try", "old answer"]);
      expect(restored.bots[0]?.messages).toEqual([root, question, answer]);
    });
  });

  it("uses the same immediate reconciliation for a channel", () => {
    const group: Group = {
      id: "preview-room",
      threadId: "preview-room-thread",
      name: "Preview room",
      memberIds: [bot.id],
      defaultResponder: { kind: "member", botId: bot.id },
      bulletin: "",
      unread: false,
      createdAt: 1,
      messages: [],
    };
    const sent = reducer(
      { ...initialState, groups: [group] },
      {
        type: "sendGroup",
        groupId: group.id,
        threadId: group.threadId,
        sendId: "room-preview",
        text: "show this",
      },
    );
    expect(sent.groups[0]?.messages).toEqual([
      expect.objectContaining({ id: "optimistic-room-preview", sendId: "room-preview" }),
    ]);

    const canonical: Message = {
      id: "server-room-message",
      role: "user",
      kind: "text",
      text: "show this",
      at: 2,
      sendId: "room-preview",
    };
    const reconciled = reducer(sent, {
      type: "messageAdded",
      threadId: group.threadId,
      message: canonical,
    });
    expect(reconciled.groups[0]?.messages).toEqual([canonical]);
  });
});

describe("cross-client bot creation", () => {
  it("opens a bot's logs without retaining stale filters on a later global visit", () => {
    const focused = reducer(initialState, { type: "showRoutines", section: "logs", view: "list", botId: "echo", routineId: "routine-1" });
    expect(focused.routinesOpen).toBe(true);
    expect(focused.routinesFocus).toEqual({ section: "logs", view: "list", botId: "echo", routineId: "routine-1", nonce: 1 });
    const all = reducer(focused, { type: "showRoutines" });
    expect(all.routinesFocus).toEqual({ section: undefined, view: undefined, botId: undefined, routineId: undefined, nonce: 2 });
    const failures = reducer(focused, { type: "showRoutines", section: "logs" });
    expect(failures.routinesFocus).toEqual({ section: "logs", view: undefined, botId: undefined, routineId: undefined, nonce: 2 });
  });

  it("carries the problems filter and drops it on a plain visit", () => {
    const focused = reducer(initialState, { type: "showRoutines", section: "logs", runStatus: "problems" });
    expect(focused.routinesFocus).toEqual({ section: "logs", view: undefined, botId: undefined, routineId: undefined, runStatus: "problems", nonce: 1 });
    const plain = reducer(focused, { type: "showRoutines", section: "logs" });
    expect(plain.routinesFocus).toEqual({ section: "logs", view: undefined, botId: undefined, routineId: undefined, runStatus: undefined, nonce: 2 });
  });

  it("closes the routines calendar when a chat is selected or it is dismissed", () => {
    const open = reducer({ ...initialState, settingsOpen: true }, { type: "showRoutines" });
    expect(open.settingsOpen).toBe(false);
    expect(reducer(open, { type: "closeRoutines" }).routinesOpen).toBe(false);
    expect(reducer(open, { type: "select", id: "echo" }).routinesOpen).toBe(false);
  });

  it("leaves the bulk-seen sweep to the server's emitted receipts", () => {
    expect(reducer(initialState, { type: "markAllRoutineRunsSeen" })).toBe(initialState);
  });

  it("adds an announced bot before its greeting frames arrive", () => {
    const announced = {
      id: "phone-bot",
      threadId: "phone-thread",
      name: "Scout",
      title: "",
      description: "",
      notifications: true,
      color: "green",
      unread: false,
      modelSelection: { instanceId: "codex", model: "default" },
    } satisfies Omit<Bot, "messages">;

    const added = reducer(initialState, { type: "botPatched", bot: announced });

    expect(added.bots).toEqual([{ ...announced, messages: [] }]);

    const greeting = {
      id: "greeting",
      role: "bot",
      kind: "text",
      text: "Hey — I'm Scout. Nice to meet you.",
      at: 2,
    } satisfies Message;
    const greeted = reducer(added, {
      type: "messageAdded",
      threadId: announced.threadId,
      message: greeting,
    });

    expect(greeted.bots[0]?.messages).toEqual([greeting]);
  });
});

describe("routine receipt retention", () => {
  it("distinguishes a failed load from an empty schedule and recovers on hydration", () => {
    expect(initialState.routinesLoadState).toBe("loading");
    const failed = reducer(initialState, { type: "routinesLoadFailed" });
    expect(failed.routinesLoadState).toBe("error");
    const ready = reducer(failed, { type: "routinesHydrated", routines: [], runs: [] });
    expect(ready.routinesLoadState).toBe("ready");
    expect(ready.routines).toEqual([]);
  });

  const run = (id: string, scheduledFor: number, status: RoutineRun["status"]): RoutineRun => ({
    id,
    routineId: "routine",
    routineName: "Check inbox",
    target: "bot",
    botId: "echo",
    runOn: "dog",
    scheduledFor,
    status,
    manual: false,
    createdAt: scheduledFor,
  });

  it("trims finished history without hiding older active work", () => {
    const waiting = run("waiting", 0, "waiting");
    const history = Array.from({ length: 2_000 }, (_, index) =>
      run(`finished-${index}`, index + 1, "completed"),
    );

    const hydrated = reducer(initialState, {
      type: "routinesHydrated",
      routines: [],
      runs: [waiting, ...history],
    });
    expect(hydrated.routineRuns).toHaveLength(2_000);
    expect(hydrated.routineRuns).toContainEqual(waiting);

    const running = { ...waiting, status: "running" as const, startedAt: 2_000 };
    const activePatched = reducer(hydrated, {
      type: "routineRunPatched",
      run: running,
    });
    expect(activePatched.routineRuns).toContainEqual(running);

    const next = reducer(activePatched, {
      type: "routineRunPatched",
      run: run("newest", 2_001, "completed"),
    });
    expect(next.routineRuns).toHaveLength(2_000);
    expect(next.routineRuns).toContainEqual(running);
    expect(next.routineRuns[0]?.id).toBe("newest");
  });
});

describe("canonical message races", () => {
  it("does not rewind the active branch when POST repeats a user message after the reply", () => {
    const sent = {
      id: "sent",
      role: "user",
      kind: "text",
      text: "Ship it",
      at: 1,
      parentId: null,
    } satisfies Message;
    const reply = {
      id: "reply",
      role: "bot",
      kind: "text",
      text: "Done",
      at: 2,
      parentId: sent.id,
    } satisfies Message;
    const bot = {
      id: "race-bot",
      threadId: "race-thread",
      name: "Race",
      title: "",
      description: "",
      notifications: true,
      color: "green",
      unread: false,
      modelSelection: { instanceId: "codex", model: "default" },
      messages: [sent, reply],
      activeLeafId: reply.id,
    } satisfies Bot;
    const state = { ...initialState, bots: [bot] };

    const next = reducer(state, {
      type: "messageAdded",
      threadId: bot.threadId,
      message: sent,
    });

    expect(next).toBe(state);
    expect(next.bots[0]?.activeLeafId).toBe(reply.id);
    expect(next.bots[0]?.messages).toEqual([sent, reply]);
  });
});

describe("computer destination announcements", () => {
  it.each(["botPatched", "taskSwitched", "botPatchedSwitch"] as const)("clears the old target on Auto via %s", (kind) => {
    const bot: Bot = {
      id: "computer-bot", threadId: "computer-thread", name: "Ziggy", title: "", description: "",
      notifications: true, color: "green", unread: false,
      modelSelection: { instanceId: "codex", model: "default" }, computer: "browser",
      messages: [{ id: "message", role: "user", kind: "text", at: 1, text: "Keep this conversation" }],
    };
    const { computer: _oldComputer, ...announcement } = bot;
    const next = reducer({ ...initialState, bots: [bot] }, {
      type: kind === "taskSwitched" ? "taskSwitched" : "botPatched",
      bot: { ...announcement, threadId: kind === "botPatchedSwitch" ? "replacement-thread" : bot.threadId },
    });
    expect(next.bots[0]?.computer).toBeUndefined();
    expect(next.bots[0]?.messages).toEqual(bot.messages);
  });
});

describe("tool selection announcements", () => {
  it.each(["botPatched", "taskSwitched", "botPatchedSwitch"] as const)("clears the saved restriction when the server returns to all tools via %s", kind => {
    const bot: Bot = { id: "scoped", threadId: "old", name: "Scope fixture", title: "", description: "",
      notifications: false, color: "green", unread: false, modelSelection: { instanceId: "pi", model: "local" },
      toolScope: { allow: [] }, messages: [] };
    const { toolScope: _scope, ...announcement } = bot;
    const next = reducer({ ...initialState, bots: [bot] }, {
      type: kind === "taskSwitched" ? "taskSwitched" : "botPatched",
      bot: { ...announcement, threadId: kind === "botPatchedSwitch" ? "new" : bot.threadId },
    });
    expect(next.bots[0]?.toolScope).toBeUndefined();
  });
});

describe("teammate wait announcements", () => {
  const waiting: Bot = {
    id: "wait-bot", threadId: "wait-thread", name: "Scooter", title: "", description: "",
    notifications: true, color: "green", unread: false,
    modelSelection: { instanceId: "codex", model: "default" }, busy: true, activity: "working", waitingForTeammates: true,
    messages: [{ id: "message", role: "user", kind: "text", at: 1, text: "Keep this conversation" }],
  };
  it.each(["botPatched", "taskSwitched", "botPatchedSwitch"] as const)("clears the wait when a working frame reports settlement via %s", (kind) => {
    const announcement = { ...waiting, waitingForTeammates: false };
    const next = reducer({ ...initialState, bots: [waiting] }, {
      type: kind === "taskSwitched" ? "taskSwitched" : "botPatched",
      bot: { ...announcement, threadId: kind === "botPatchedSwitch" ? "replacement-thread" : waiting.threadId },
    });
    expect(next.bots[0]?.waitingForTeammates).toBe(false);
    expect(next.bots[0]?.messages).toEqual(waiting.messages);
  });

  it("clears the wait on an idle frame too, not only a working one", () => {
    const announcement = { ...waiting, waitingForTeammates: false };
    const next = reducer({ ...initialState, bots: [waiting] }, { type: "botPatched", bot: { ...announcement, busy: false, activity: "idle" } });
    expect(next.bots[0]?.waitingForTeammates).toBe(false);
    expect(next.bots[0]?.busy).toBe(false);
  });

  it("keeps the wait painted while the frame still carries it", () => {
    const { messages, ...rest } = waiting;
    const next = reducer({ ...initialState, bots: [waiting] }, { type: "botPatched", bot: rest });
    expect(next.bots[0]?.waitingForTeammates).toBe(true);
    expect(next.bots[0]?.messages).toBe(messages);
  });
});

describe("browser profile announcements", () => {
  it.each([undefined, null, "guest", "another-profile"])("replaces an old shared profile with %s without losing chat", (profile) => {
    const bot: Bot = {
      id: "browser-bot", threadId: "browser-thread", name: "Pepper", title: "", description: "",
      notifications: true, color: "green", unread: false,
      modelSelection: { instanceId: "codex", model: "default" }, browserProfile: "old-profile",
      messages: [{ id: "message", role: "user", kind: "text", at: 1, text: "Keep this conversation" }],
    };
    const { messages, browserProfile: _oldProfile, ...announcement } = bot;
    const next = reducer({ ...initialState, bots: [bot] }, {
      type: "botPatched", bot: { ...announcement, ...(profile === undefined ? {} : { browserProfile: profile }) },
    });
    expect(next.bots[0]?.browserProfile).toBe(profile);
    expect(next.bots[0]?.messages).toBe(messages);
  });
});

describe("sections and the main dog", () => {
  const bot = (id: string, section: string, chiefOfStaff = false) => ({
    id,
    threadId: `thread-${id}`,
    name: id,
    title: "",
    description: "",
    notifications: true,
    color: "green" as const,
    unread: false,
    modelSelection: { instanceId: "codex", model: "default" },
    section,
    chiefOfStaff,
  });

  it("atomically removes a deleted team and its assignments before SSE arrives", () => {
    const member = { ...bot("member", "Delivery"), messages: [] };
    const other = { ...bot("other", "Personal"), messages: [] };
    const group = { id: "group", threadId: "thread", section: "Delivery", name: "Review", memberIds: [], defaultResponder: { kind: "mentions" }, createdAt: 1, bulletin: "", messages: [], unread: false } satisfies Group;
    const next = reducer({ ...initialState, bots: [member, other], groups: [group], sections: ["Delivery", "Personal"] },
      { type: "sectionDeleted", section: "Delivery", sections: ["Personal"] });
    expect(next.sections).toEqual(["Personal"]);
    expect(next.bots[0].section).toBeUndefined();
    expect(next.groups[0].section).toBeUndefined();
    expect(next.bots[0].messages).toBe(member.messages);
    expect(next.bots[1]).toBe(other);
  });

  it("clears previous membership when a complete bot frame moves it to General", () => {
    const current = { ...bot("moved", "Delivery"), messages: [] };
    const { section: _oldSection, ...announcement } = current;
    const next = reducer({ ...initialState, bots: [current], sections: ["Delivery"] }, { type: "botPatched", bot: announcement });
    expect(next.bots[0].section).toBeUndefined();
    expect(next.sections).toEqual(["Delivery"]);
  });

  it("clears full group membership without treating a partial patch as a move", () => {
    const group = { id: "group", threadId: "thread", section: "Delivery", name: "Review", memberIds: [], defaultResponder: { kind: "mentions" }, createdAt: 1, bulletin: "", messages: [], unread: false } satisfies Group;
    const state = { ...initialState, groups: [group] };
    expect(reducer(state, { type: "groupPatched", group: { id: group.id, unread: true } }).groups[0].section).toBe("Delivery");
    const { section: _oldSection, ...announcement } = group;
    expect(reducer(state, { type: "groupPatched", group: announcement }).groups[0].section).toBeUndefined();
  });

  it("falls back to the main dog when the last selection is gone", () => {
    const newest = { ...bot("newest", "Work"), messages: [] };
    const main = { ...bot("main", "Personal", true), hidden: true, messages: [] };
    const room = { id: "room", threadId: "room-thread", name: "Room", memberIds: [], defaultResponder: { kind: "mentions" }, createdAt: 1, bulletin: "", messages: [], unread: false } satisfies Group;
    const hydrated = reducer({ ...initialState, selectedId: "gone" }, { type: "hydrate", bots: [newest, main], groups: [room], computerControl: {} });
    expect(hydrated.selectedId).toBe("main");
    const kept = reducer({ ...initialState, selectedId: "newest" }, { type: "hydrate", bots: [newest, main], groups: [room], computerControl: {} });
    expect(kept.selectedId).toBe("newest");
    expect(reducer({ ...kept, selectedId: "room" }, { type: "groupDeleted", groupId: "room" }).selectedId).toBe("main");
    expect(reducer(kept, { type: "deleteBot", botId: "newest" }).selectedId).toBe("main");
  });

  it("moves the one main dog across sections when a new one is announced", () => {
    const workChief = bot("work-a", "Work", true);
    const workCandidate = bot("work-b", "Work");
    const personalChief = bot("personal", "Personal", true);
    const state = {
      ...initialState,
      bots: [workChief, workCandidate, personalChief].map((candidate) => ({ ...candidate, messages: [] })),
    };

    const next = reducer(state, {
      type: "botPatched",
      bot: { ...workCandidate, chiefOfStaff: true },
    });

    expect(next.bots.filter((candidate) => candidate.chiefOfStaff).map((candidate) => candidate.id)).toEqual([workCandidate.id]);
    expect(next.bots.find((candidate) => candidate.id === personalChief.id)?.chiefOfStaff).toBe(false);
  });

  it("keeps a single main dog during an optimistic settings update", () => {
    const workChief = bot("work-a", "Work", true);
    const workCandidate = bot("work-b", "Work");
    const personalChief = bot("personal", "Personal", true);
    const state = {
      ...initialState,
      bots: [workChief, workCandidate, personalChief].map((candidate) => ({ ...candidate, messages: [] })),
    };

    const next = reducer(state, {
      type: "updateBot",
      botId: workCandidate.id,
      patch: { chiefOfStaff: true },
    });

    expect(next.bots.filter((candidate) => candidate.chiefOfStaff).map((candidate) => candidate.id)).toEqual([workCandidate.id]);
    expect(next.bots.find((candidate) => candidate.id === workChief.id)?.chiefOfStaff).toBe(false);
  });

  it("optimistically clears an explicit computer when Auto is selected", () => {
    const current = { ...bot("cloud-bot", "Work"), computer: "cloud" as const, messages: [] };
    const next = reducer({ ...initialState, bots: [current] }, {
      type: "updateBot",
      botId: current.id,
      patch: { computer: null },
    });

    expect(next.bots[0]?.computer).toBeUndefined();
  });
});

describe("pending queued chip", () => {
  const bot = {
    id: "b1",
    threadId: "t1",
    name: "Ada",
    title: "",
    description: "",
    notifications: false,
    color: "green",
    unread: false,
    modelSelection: { instanceId: "acp", model: "fake" },
  } satisfies Omit<Bot, "messages">;

  it("records queue-fallback text and drops it when that user line lands", () => {
    const withBot = reducer(initialState, { type: "botPatched", bot });
    const queued = reducer(withBot, {
      type: "pendingQueued",
      threadId: "t1",
      queueId: "q1",
      text: "later",
    });
    expect(queued.pendingQueued).toEqual({ t1: [{ queueId: "q1", text: "later" }] });
    const landed = reducer(queued, {
      type: "consumePendingQueued",
      threadId: "t1",
      queueId: "q1",
    });
    expect(landed.pendingQueued).toEqual({});
  });

  it("retains capacity explanation only on its queued thread until dispatch", () => {
    const queued = reducer(initialState, {
      type: "pendingQueued", threadId: "t1", queueId: "capacity-1", text: "later", reason: "capacity",
    });
    expect(queued.pendingQueued).toEqual({ t1: [{ queueId: "capacity-1", text: "later", reason: "capacity" }] });
    expect(reducer(queued, {
      type: "consumePendingQueued", threadId: "t1", queueId: "capacity-1",
    }).pendingQueued).toEqual({});
  });

  it("starts mascot work motion when the queued line is released into the transcript", () => {
    const withBot = reducer(initialState, { type: "botPatched", bot });
    const landed = reducer(withBot, {
      type: "messageAdded",
      threadId: "t1",
      message: {
        id: "landed",
        at: 2,
        role: "user",
        kind: "text",
        text: "now run this",
        queueId: "q-landed",
      },
    });

    expect(landed.mascotMotion).toMatchObject({ botId: "b1", kind: "working" });
  });

  it("blinks when a step finishes in the middle of a turn, saving the glad face for the finished turn", () => {
    const withBot = reducer(initialState, { type: "botPatched", bot });
    const ran = reducer(withBot, { type: "messageAdded", threadId: "t1", message: { id: "ran", at: 2, role: "bot", kind: "activity", tool: { name: "Bash", ok: true } } });
    expect(ran.mascotMotion).toMatchObject({ botId: "b1", kind: "blink" });
    const patched = reducer(ran, { type: "messagePatched", threadId: "t1", message: { id: "ran", at: 2, role: "bot", kind: "activity", tool: { name: "Bash", ok: true } } });
    expect(patched.mascotMotion).toMatchObject({ botId: "b1", kind: "blink" });
    const failed = reducer(ran, { type: "messageAdded", threadId: "t1", message: { id: "failed", at: 3, role: "bot", kind: "activity", tool: { name: "Bash", ok: false } } });
    expect(failed.mascotMotion).toMatchObject({ botId: "b1", kind: "failure" });
  });

  it("keeps a Shift+Enter multiline message as one entry", () => {
    const withBot = reducer(initialState, { type: "botPatched", bot });
    const queued = reducer(withBot, {
      type: "pendingQueued",
      threadId: "t1",
      queueId: "q-ml",
      text: "line one\nline two",
    });
    expect(queued.pendingQueued).toEqual({ t1: [{ queueId: "q-ml", text: "line one\nline two" }] });
    const landed = reducer(queued, {
      type: "consumePendingQueued",
      threadId: "t1",
      queueId: "q-ml",
    });
    expect(landed.pendingQueued).toEqual({});
  });

  it("leaves the chip on the old thread after a task switch", () => {
    const withBot = reducer(initialState, { type: "botPatched", bot });
    const queued = reducer(withBot, {
      type: "pendingQueued",
      threadId: "t1",
      queueId: "q-stay",
      text: "stay here",
    });
    const switched = reducer(queued, {
      type: "botPatched",
      bot: { ...bot, threadId: "t2", messages: [] },
    });
    expect(switched.pendingQueued).toEqual({ t1: [{ queueId: "q-stay", text: "stay here" }] });
    expect(switched.pendingQueued[switched.bots[0]!.threadId]).toBeUndefined();
    const drained = reducer(switched, {
      type: "consumePendingQueued",
      threadId: "t1",
      queueId: "q-stay",
    });
    expect(drained.pendingQueued).toEqual({});
  });

  it("consumes only the matching queue id when two pending lines share text", () => {
    const withBot = reducer(initialState, { type: "botPatched", bot });
    const first = reducer(withBot, {
      type: "pendingQueued",
      threadId: "t1",
      queueId: "qa",
      text: "same",
    });
    const both = reducer(first, {
      type: "pendingQueued",
      threadId: "t1",
      queueId: "qb",
      text: "same",
    });
    expect(both.pendingQueued).toEqual({
      t1: [
        { queueId: "qa", text: "same" },
        { queueId: "qb", text: "same" },
      ],
    });
    const afterOther = reducer(both, {
      type: "consumePendingQueued",
      threadId: "t1",
      queueId: "qa",
    });
    expect(afterOther.pendingQueued).toEqual({ t1: [{ queueId: "qb", text: "same" }] });
  });

  it("does not add a chip when the drain frame arrives before the POST continuation", () => {
    const withBot = reducer(initialState, { type: "botPatched", bot });
    const drained = reducer(withBot, {
      type: "consumePendingQueued",
      threadId: "t1",
      queueId: "q1",
    });
    expect(drained.pendingQueued).toEqual({});
    const late = reducer(drained, {
      type: "pendingQueued",
      threadId: "t1",
      queueId: "q1",
      text: "later",
    });
    expect(late.pendingQueued).toEqual({});
    expect(late.consumedQueueIds).toEqual({});
  });

  it("reconciles a missed drain from hydration and rejects its late POST continuation", () => {
    const withBot = reducer(initialState, { type: "botPatched", bot });
    const queued = reducer(withBot, {
      type: "pendingQueued",
      threadId: "t1",
      queueId: "q-snapshot",
      text: "already ran",
    });
    const canonical = {
      id: "m-snapshot",
      at: 100,
      role: "user",
      kind: "text",
      text: "already ran",
      queueId: "q-snapshot",
    } satisfies Message;
    const hydrated = reducer(queued, {
      type: "hydrate",
      bots: [{ ...bot, messages: [canonical] }],
      groups: [],
      computerControl: {},
    });

    expect(hydrated.pendingQueued).toEqual({});
    expect(hydrated.consumedQueueIds["q-snapshot"]).toBe(true);
    const late = reducer(hydrated, {
      type: "pendingQueued",
      threadId: "t1",
      queueId: "q-snapshot",
      text: "already ran",
    });
    expect(late.pendingQueued).toEqual({});
    expect(late.consumedQueueIds["q-snapshot"]).toBeUndefined();
  });

  it("restores a queued sibling on reload and preserves group-local queues", () => {
    const group: Group = { id: "team", name: "Team", threadId: "team-thread", memberIds: [], createdAt: 1,
      defaultResponder: { kind: "everyone" }, bulletin: "", unread: false, messages: [] };
    const state = { ...initialState, groups: [group], pendingQueued: { "team-thread": [{ queueId: "team-q", text: "team work" }] } };
    const queues = { sibling: [{ queueId: "sibling-q", text: "waiting after refresh", reason: "capacity" as const }] };
    const hydrated = reducer(state, { type: "hydrate", bots: [{ ...bot, messages: [] }], groups: [group], computerControl: {}, botQueuedMessages: queues });
    expect(hydrated.pendingQueued).toEqual({ ...queues, "team-thread": state.pendingQueued["team-thread"] });
    const cancelled = reducer(hydrated, { type: "botQueues", queues: {} });
    expect(cancelled.pendingQueued).toEqual(state.pendingQueued);
    const late = reducer(cancelled, { type: "pendingQueued", threadId: "sibling", queueId: "sibling-q", text: "waiting after refresh" });
    expect(late.pendingQueued).toEqual(state.pendingQueued);
  });

  it("folds queue snapshots without duplicating a later send response or reviving drained work", () => {
    const queues = { t1: [{ queueId: "remote-q", text: "remote send" }] };
    const restored = reducer(reducer(initialState, { type: "botPatched", bot }), { type: "botQueues", queues });
    const duplicate = reducer(restored, { type: "pendingQueued", threadId: "t1", queueId: "remote-q", text: "remote send" });
    expect(duplicate.pendingQueued).toEqual(queues);
    const drained = reducer(duplicate, { type: "messageAdded", threadId: "t1", message: {
      id: "drained-q", at: 10, role: "user", kind: "text", queueId: "remote-q", text: "remote send",
    } });
    expect(reducer(drained, { type: "botQueues", queues }).pendingQueued).toEqual({});
  });

  it.each(["drain", "cancel"])("does not resurrect an offscreen queue after an early SSE receipt and %s", (operation) => {
    const queues = { sibling: [{ queueId: "early-q", text: "waiting" }] };
    const queued = reducer(reducer(initialState, { type: "botPatched", bot }), { type: "botQueues", queues });
    const removed = reducer(queued, operation === "drain"
      ? { type: "consumePendingQueued", threadId: "sibling", queueId: "early-q" }
      : { type: "cancelQueued", botId: bot.id, threadId: "sibling", queueId: "early-q" });
    const snapshot = reducer(removed, { type: "botQueues", queues: {} });
    expect(reducer(snapshot, { type: "pendingQueued", threadId: "sibling", queueId: "early-q", text: "waiting" }).pendingQueued).toEqual({});
  });

  it("keeps a fresh cancellation receipt ahead of old transcript receipts", () => {
    const messages = Array.from({ length: 65 }, (_, i): Message => ({
      id: `old-${i}`, queueId: `old-q-${i}`, at: i, role: "user", kind: "text", text: "old queued message",
    }));
    const queued = reducer(reducer(initialState, { type: "botPatched", bot: { ...bot, messages } }), {
      type: "botQueues", queues: { sibling: [{ queueId: "new-q", text: "new waiting message" }] },
    });
    const removed = reducer(queued, { type: "botQueues", queues: {} });
    expect(removed.consumedQueueIds["new-q"]).toBe(true);
    expect(Object.keys(removed.consumedQueueIds)).toHaveLength(64);
    expect(reducer(removed, { type: "pendingQueued", threadId: "sibling", queueId: "new-q", text: "new waiting message" }).pendingQueued).toEqual({});
  });

  it("bounds unmatched queue tombstones from other clients", () => {
    const withBot = reducer(initialState, { type: "botPatched", bot });
    let state = withBot;
    for (let index = 0; index < 100; index += 1) {
      state = reducer(state, {
        type: "consumePendingQueued",
        threadId: "t1",
        queueId: `foreign-${index}`,
      });
    }

    expect(Object.keys(state.consumedQueueIds)).toHaveLength(64);
    expect(state.consumedQueueIds["foreign-0"]).toBeUndefined();
    expect(state.consumedQueueIds["foreign-99"]).toBe(true);

    const late = reducer(state, {
      type: "pendingQueued",
      threadId: "t1",
      queueId: "foreign-99",
      text: "already drained",
    });
    expect(late.pendingQueued).toEqual({});
    expect(late.consumedQueueIds["foreign-99"]).toBeUndefined();
  });

  it("drops a cancelled pending chip without waiting for drain", () => {
    const withBot = reducer(initialState, { type: "botPatched", bot });
    const queued = reducer(withBot, {
      type: "pendingQueued",
      threadId: "t1",
      queueId: "q-drop",
      text: "never mind",
    });
    const cancelled = reducer(queued, {
      type: "cancelQueued",
      botId: "b1",
      queueId: "q-drop",
    });
    expect(cancelled.pendingQueued).toEqual({});
  });

  it("drops a cancelled channel follow-up from its original task", () => {
    const queued = reducer(initialState, {
      type: "pendingQueued",
      threadId: "room-task-1",
      queueId: "q-room-drop",
      text: "never mind",
    });
    const cancelled = reducer(queued, {
      type: "cancelGroupQueued",
      groupId: "room-1",
      threadId: "room-task-1",
      queueId: "q-room-drop",
    });
    expect(cancelled.pendingQueued).toEqual({});
  });
});

describe("scrollback pages", () => {
  const message = (id: string, at: number) =>
    ({ id, at, role: "user", kind: "text", text: id }) as never as Message;
  const bot = {
    id: "bot-1",
    threadId: "thread-1",
    messages: [message("m3", 3), message("m4", 4)],
    hasMore: true,
  } as never as Bot;
  const state = { ...initialState, bots: [bot] };

  it("marks the thread loading so one click cannot ask twice", () => {
    const loading = reducer(state, { type: "loadOlderMessages", threadId: "thread-1" });
    expect(loading.loadingOlder["thread-1"]).toBe(true);
    expect(reducer(loading, { type: "loadOlderMessages", threadId: "thread-1" })).toBe(loading);
  });

  it("prepends a page, keeps held copies, and clears the flag", () => {
    const loading = reducer(state, { type: "loadOlderMessages", threadId: "thread-1" });
    const next = reducer(loading, {
      type: "olderMessages",
      threadId: "thread-1",
      generation: loading.transcriptGeneration["thread-1"] ?? 0,
      messages: [message("m1", 1), message("m2", 2), message("m3", 3)],
      hasMore: false,
    });
    expect(next.bots[0].messages.map((m) => m.id)).toEqual(["m1", "m2", "m3", "m4"]);
    expect(next.bots[0].hasMore).toBe(false);
    expect(next.loadingOlder).toEqual({});
  });

  it("drops a page that was in flight across a rewind, and stops the spinner", () => {
    const withLeaf = { ...bot, activeLeafId: "m4" } as never as Bot;
    const loading = reducer({ ...initialState, bots: [withLeaf] }, { type: "loadOlderMessages", threadId: "thread-1" });
    const generation = loading.transcriptGeneration["thread-1"] ?? 0;

    const rewound = reducer(loading, { type: "threadActive", threadId: "thread-1", activeLeafId: "m3" });
    expect(rewound.transcriptGeneration["thread-1"]).not.toBe(generation);

    const landed = reducer(rewound, {
      type: "olderMessages",
      threadId: "thread-1",
      generation,
      messages: [message("abandoned", 1)],
      hasMore: false,
    });
    expect(landed.bots[0].messages.map((m) => m.id)).toEqual(["m3", "m4"]);
    expect(landed.bots[0].hasMore).toBe(true);
    expect(landed.loadingOlder).toEqual({});
  });

  it("still lands a page over messages that arrived while it was on the wire", () => {
    const loading = reducer({ ...initialState, bots: [bot] }, { type: "loadOlderMessages", threadId: "thread-1" });
    const generation = loading.transcriptGeneration["thread-1"] ?? 0;
    const appended = reducer(loading, {
      type: "messageAdded",
      threadId: "thread-1",
      message: message("m5", 5) as never as Message,
    });
    const landed = reducer(appended, {
      type: "olderMessages",
      threadId: "thread-1",
      generation,
      messages: [message("m2", 2)],
      hasMore: true,
    });
    expect(landed.bots[0].messages.map((m) => m.id)).toEqual(["m2", "m3", "m4", "m5"]);
    expect(landed.loadingOlder).toEqual({});
  });

  it("keeps the open transcript's scrollback answer when a bot frame does not switch it", () => {
    const open = { ...bot, tasks: [{ threadId: "thread-1", title: "Long", createdAt: 1 }] } as never as Bot;
    const opened = reducer({ ...initialState, bots: [open] }, {
      type: "botPatched",
      bot: { ...open, threadId: "thread-2", tasks: [{ threadId: "thread-2", title: "New", createdAt: 2 }, ...open.tasks!], messages: [], hasMore: false } as never,
    });
    expect(opened.bots[0]).toMatchObject({ threadId: "thread-1", hasMore: true });
    expect(opened.bots[0].messages.map((m) => m.id)).toEqual(["m3", "m4"]);
    const loaded = { ...initialState, bots: [{ ...open, hasMore: false }] };
    const replied = reducer(loaded, { type: "botPatched", bot: { ...open, messages: [message("m4", 4)], hasMore: true } as never });
    expect(replied.bots[0].messages.map((m) => m.id)).toEqual(["m3", "m4"]);
    expect(replied.bots[0].hasMore).toBe(false);
  });

  it("answers the scrollback question from a payload that carries a transcript", () => {
    const group = {
      id: "room",
      threadId: "room-thread",
      name: "Room",
      memberIds: [],
      defaultResponder: { kind: "mentions" },
      createdAt: 1,
      bulletin: "",
      unread: false,
      messages: [message("m9", 9)],
      hasMore: true,
    } as never as Group;
    const withRoom = { ...initialState, groups: [group] };
    const complete = reducer(withRoom, {
      type: "groupPatched",
      group: { id: "room", threadId: "room-thread", messages: [message("m8", 8), message("m9", 9)] } as never as Group,
    });
    expect(complete.groups[0].hasMore).toBe(false);
    const renamed = reducer(withRoom, { type: "groupPatched", group: { id: "room", name: "Renamed" } });
    expect(renamed.groups[0].hasMore).toBe(true);
  });
});

describe("a room's work state frames", () => {
  const room = { id: "room", threadId: "room-thread", name: "Room", memberIds: [], defaultResponder: { kind: "mentions" }, createdAt: 1, bulletin: "", unread: false, messages: [] } as never as Group;
  const running = { kind: "running" as const, dogs: [{ id: "scout", name: "Scout" }] };

  it("keeps the room's work from a frame and updates it with the next one, and leaves it alone when a frame has none", () => {
    const first = reducer({ ...initialState, groups: [room] }, { type: "groupPatched", group: { id: "room", work: running } });
    expect(first.groups[0]!.work).toEqual(running);
    const asking = reducer(first, { type: "groupPatched", group: { id: "room", work: { kind: "needs-you", what: "Allow?" } } });
    expect(asking.groups[0]!.work).toEqual({ kind: "needs-you", what: "Allow?" });
    expect(reducer(asking, { type: "groupPatched", group: { id: "room", unread: true } }).groups[0]!.work).toEqual({ kind: "needs-you", what: "Allow?" });
    expect(reducer({ ...initialState, groups: [room] }, { type: "groupPatched", group: { id: "room", name: "Renamed" } }).groups[0]!.work).toBeUndefined();
  });

  it("keeps the work of a room it first hears of", () => {
    const next = reducer(initialState, { type: "groupPatched", group: { id: "new", threadId: "t", name: "New", work: running } as never as Group });
    expect(next.groups[0]!.work).toEqual(running);
  });
});

describe("messageAdded leaf adoption", () => {
  const baseBot = {
    id: "bot-1",
    threadId: "thread-1",
    messages: [
      { id: "m1", at: 1, role: "bot", kind: "text", text: "turn done" },
      { id: "m2", at: 2, parentId: "m1", role: "user", kind: "text", text: "next question" },
    ],
    activeLeafId: "m2",
  } as never as Bot;
  const state = { ...initialState, bots: [baseBot] };

  it("adopts the leaf for a message chaining onto it", () => {
    const next = reducer(state, {
      type: "messageAdded",
      threadId: "thread-1",
      message: { id: "m3", at: 3, parentId: "m2", role: "bot", kind: "text", text: "reply" } as never as Message,
    });
    expect(next.bots[0].activeLeafId).toBe("m3");
  });

  it("keeps the leaf when a late artifact is chain-inserted mid-branch", () => {
    const next = reducer(state, {
      type: "messageAdded",
      threadId: "thread-1",
      message: { id: "shot", at: 3, parentId: "m1", role: "bot", kind: "screen", png: "x" } as never as Message,
    });
    expect(next.bots[0].activeLeafId).toBe("m2");
    expect(next.bots[0].messages.map((m) => m.id)).toContain("shot");
  });

  it("catches a leaf that fell behind up to a message continuing its line", () => {
    const behind = {
      ...initialState,
      bots: [{ ...baseBot, messages: [...baseBot.messages, { id: "m3", at: 3, parentId: "m2", role: "bot", kind: "text", text: "on it" } as never as Message] }],
    };
    const next = reducer(behind, {
      type: "messageAdded",
      threadId: "thread-1",
      message: { id: "m4", at: 4, parentId: "m3", role: "bot", kind: "text", text: "done" } as never as Message,
    });
    expect(next.bots[0].activeLeafId).toBe("m4");
    expect(visibleMessages(next.bots[0]).map((m) => m.id)).toEqual(["m1", "m2", "m3", "m4"]);
  });

  it("keeps the leaf when a message continues another branch", () => {
    const branched = {
      ...initialState,
      bots: [{ ...baseBot, messages: [...baseBot.messages, { id: "m2b", at: 3, parentId: "m1", role: "user", kind: "text", text: "earlier try" } as never as Message] }],
    };
    const next = reducer(branched, {
      type: "messageAdded",
      threadId: "thread-1",
      message: { id: "m3b", at: 4, parentId: "m2b", role: "bot", kind: "text", text: "old reply" } as never as Message,
    });
    expect(next.bots[0].activeLeafId).toBe("m2");
  });
});

describe("bot settings section", () => {
  const bot = {
    id: "test-bot",
    threadId: "test-thread",
    name: "Test",
    title: "",
    description: "",
    notifications: true,
    color: "green",
    unread: false,
    modelSelection: { instanceId: "x", model: "y" },
    messages: [],
  } as never as Bot;

  it("toggleSettings with a section sets it and opens", () => {
    const next = reducer(initialState, {
      type: "toggleSettings",
      open: true,
      section: "identity",
    });
    expect(next.settingsOpen).toBe(true);
    expect(next.botSettingsSection).toBe("identity");
    expect(next.botSettingsExpandAccordion).toBe(true);
  });

  it("toggleSettings leaves the computer panel open, closes app settings", () => {
    const withPanels = { ...initialState, computerOpen: true, appSettingsOpen: true };
    const next = reducer(withPanels, { type: "toggleSettings", open: true });
    expect(next.settingsOpen).toBe(true);
    expect(next.computerOpen).toBe(true);
    expect(next.appSettingsOpen).toBe(false);
  });

  it("reopens the same section after a collapse without remounting settings", () => {
    const opened = reducer(initialState, { type: "toggleSettings", open: true, section: "usage" });
    const collapsed = reducer(opened, { type: "toggleSettings", open: true });
    expect(collapsed.settingsOpen).toBe(true);
    expect(collapsed.botSettingsExpandAccordion).toBe(false);
    const reopened = reducer(collapsed, { type: "toggleSettings", open: true, section: "usage" });
    expect(reopened.botSettingsSection).toBe("usage");
    expect(reopened.botSettingsExpandAccordion).toBe(true);
  });

  it("toggleSettings without a section keeps it", () => {
    const state = reducer(initialState, {
      type: "toggleSettings",
      open: true,
      section: "soul",
    });
    expect(state.botSettingsExpandAccordion).toBe(true);
    const next = reducer(state, {
      type: "toggleSettings",
      open: true,
    });
    expect(next.botSettingsSection).toBe("soul");
    expect(next.botSettingsExpandAccordion).toBe(false);
  });

  it.each(["identity", "model"] as const)("opens a bot's %s settings without reading its conversations", (section) => {
    const state = {
      ...initialState,
      selectedId: "room",
      bots: [{ ...bot, unread: true }],
      groups: [{ id: "room", unread: true } as Group],
    };
    const next = reducer(state, { type: "toggleSettings", botId: bot.id, section });
    expect(next.selectedId).toBe(bot.id);
    expect(next.settingsOpen).toBe(true);
    expect(next.botSettingsSection).toBe(section);
    expect(next.botSettingsExpandAccordion).toBe(true);
    expect(next.bots).toBe(state.bots);
    expect(next.groups).toBe(state.groups);
  });

  it("switches an open settings panel to another bot without toggling it closed", () => {
    const other = { ...bot, id: "other-bot" };
    const state = {
      ...initialState,
      selectedId: bot.id,
      bots: [bot, other],
      settingsOpen: true,
      botSettingsSection: "soul" as const,
      botSettingsExpandAccordion: true,
    };
    const next = reducer(state, { type: "toggleSettings", botId: other.id });
    expect(next.selectedId).toBe(other.id);
    expect(next.settingsOpen).toBe(true);
    expect(next.botSettingsSection).toBe("overview");
    expect(next.botSettingsExpandAccordion).toBe(false);

    const model = reducer(next, { type: "toggleSettings", botId: bot.id, section: "model" });
    expect(model.settingsOpen).toBe(true);
    expect(model.botSettingsSection).toBe("model");
    expect(model.botSettingsExpandAccordion).toBe(true);
    expect(reducer(model, { type: "toggleSettings", botId: bot.id }).settingsOpen).toBe(true);
    expect(reducer(model, { type: "toggleSettings", botId: bot.id, open: false }).settingsOpen).toBe(false);
    expect(reducer(model, { type: "toggleSettings" }).settingsOpen).toBe(false);
  });

  it.each(["missing-bot", "hidden-bot", "room"])("ignores unavailable settings target %s", (botId) => {
    const state = {
      ...initialState,
      selectedId: bot.id,
      bots: [bot, { ...bot, id: "hidden-bot", hidden: true }],
      groups: [{ id: "room" } as Group],
      settingsOpen: true,
    };
    expect(reducer(state, { type: "toggleSettings", botId, section: "identity" })).toBe(state);
  });

  it("selecting a different bot resets botSettingsSection to overview", () => {
    let state = reducer(initialState, {
      type: "botAdded",
      bot: { ...bot, id: "bot-a", threadId: "thread-a" },
    });
    state = reducer(state, {
      type: "botAdded",
      bot: { ...bot, id: "bot-b", threadId: "thread-b" },
    });
    expect(state.selectedId).toBe("bot-b");

    state = reducer(state, {
      type: "toggleSettings",
      open: true,
      section: "identity",
    });
    expect(state.botSettingsSection).toBe("identity");

    const next = reducer(state, {
      type: "select",
      id: "bot-a",
    });
    expect(next.botSettingsSection).toBe("overview");
  });

  it("re-selecting the same bot keeps botSettingsSection, but selecting a different bot resets it", () => {
    let state = reducer(initialState, {
      type: "botAdded",
      bot: { ...bot, id: "bot-a", threadId: "thread-a" },
    });
    expect(state.selectedId).toBe("bot-a");

    state = reducer(state, {
      type: "toggleSettings",
      open: true,
      section: "soul",
    });
    expect(state.botSettingsSection).toBe("soul");

    state = reducer(state, {
      type: "select",
      id: "bot-a",
    });
    expect(state.botSettingsSection).toBe("soul");

    state = reducer(state, {
      type: "botAdded",
      bot: { ...bot, id: "bot-b", threadId: "thread-b" },
    });
    expect(state.selectedId).toBe("bot-b");

    state = reducer(state, {
      type: "select",
      id: "bot-a",
    });
    expect(state.botSettingsSection).toBe("overview");
  });
});

describe("live config frames", () => {
  const baseFrame: ConfigStatusFrame = {
    composio: { configured: false },
    box: { configured: false },
    vps: { configured: false, sshAlias: "" },
    rooms: { turnTimeoutMinutes: 10 },
    mcp: { callTimeoutMinutes: 10 },
    localVm: { mode: "shared", maxInstances: 1 },
  };

  it("keeps automatic recovery and its backup through live config refreshes", () => {
    const automaticRecovery = { enabled: true, backup: { instanceId: "backup", model: "fixture-model" } };
    expect(configStatusFromFrame({ ...baseFrame, automaticRecovery }).automaticRecovery).toEqual(automaticRecovery);
    expect(configStatusFromFrame({ ...baseFrame, automaticRecovery: { enabled: false } }).automaticRecovery).toEqual({ enabled: false });
  });

  it("keeps the token battery's order and resting accounts through live config refreshes", () => {
    const accountBattery = {
      enabled: true,
      order: { claudeAgent: ["claude-work", "claude"] },
      resting: { claude: { until: "2026-10-07T22:00:00.000Z", kind: "session" } },
    };
    expect(configStatusFromFrame({ ...baseFrame, accountBattery }).accountBattery).toEqual(accountBattery);
  });

  it("keeps a later.dog Cloud home's flag through live config refreshes, and adds none elsewhere", () => {
    expect(configStatusFromFrame({ ...baseFrame, cloudHome: true }).cloudHome).toBe(true);
    expect(configStatusFromFrame(baseFrame)).not.toHaveProperty("cloudHome");
  });

  it("preserves edition, budgets and billing through configStatusFromFrame", () => {
    const frame: ConfigStatusFrame = {
      ...baseFrame,
      edition: { edition: "enterprise", features: ["budgets", "billing"] },
      budgets: { monthlyUsd: 10, warnAtPercent: 80 },
      billing: { currency: "USD", prices: { default: { inputPerMillion: 1, outputPerMillion: 2 } } },
    };
    const status = configStatusFromFrame(frame);
    expect(status.edition).toEqual(frame.edition);
    expect(status.budgets).toEqual(frame.budgets);
    expect(status.billing).toEqual(frame.billing);
  });

  it("keeps saved provider keys and the fleet flag after a config SSE frame lands after a save's own response", () => {
    const saved = reducer(initialState, {
      type: "configStatus",
      config: configStatusFromFrame({ ...baseFrame, openaiCompat: { configured: true, url: "http://127.0.0.1:1/v1" } }),
    });
    const frame: ConfigStatusFrame = {
      ...baseFrame,
      anthropic: { configured: true },
      mistral: { configured: true },
      openaiCompat: { configured: true, url: "http://127.0.0.1:1/v1" },
      fleet: { available: true },
    };
    const state = reducer(saved, { type: "configStatus", config: configStatusFromFrame(frame) });
    expect(state.config).toMatchObject({
      anthropic: { configured: true },
      mistral: { configured: true },
      openaiCompat: { configured: true, url: "http://127.0.0.1:1/v1" },
      fleet: { available: true },
    });
  });

  it("carries the organisation's read-only desktop policy through a config frame", () => {
    const managedPolicy = { organizationName: "Fixture Agency", version: 2, companyModelsOnly: true, allowedEngines: ["codex"],
      mcp: { allowCustom: false, allowlist: ["github"] }, computers: { thisComputer: false, localVm: true, box: true, vps: true }, remoteAccess: false };
    expect(configStatusFromFrame({ ...baseFrame, managedPolicy }).managedPolicy).toEqual(managedPolicy);
    expect(configStatusFromFrame({ ...baseFrame, managedPolicy: null }).managedPolicy).toBeNull();
  });

  it("keeps edition, budgets and billing in state.config after a config SSE frame lands", () => {
    const frame: ConfigStatusFrame = {
      ...baseFrame,
      edition: { edition: "enterprise", features: ["budgets", "billing"] },
      budgets: { monthlyUsd: 10, warnAtPercent: 80 },
      billing: { currency: "USD" },
    };
    const state = reducer(initialState, { type: "configStatus", config: configStatusFromFrame(frame) });
    expect(state.config).toMatchObject({
      edition: { edition: "enterprise", features: ["budgets", "billing"] },
      budgets: { monthlyUsd: 10, warnAtPercent: 80 },
      billing: { currency: "USD" },
    });
  });

  it("keeps live settings when a config frame arrives", () => {
    const live = { configured: true, voice: "sol", readTypedReplies: false, idleMinutes: 7 };
    const config = configStatusFromFrame({ ...baseFrame, live });
    expect(config.live).toEqual(live);
    const state = reducer(initialState, { type: "configStatus", config });
    expect(state.config?.live).toEqual(live);
  });
});


describe("conversation model variant discoveries", () => {
  const selection = { instanceId: "opencode", model: "provider/model", variant: "minimal" };
  const owner: Bot = { id: "owner", threadId: "first", name: "Owner", title: "", description: "", notifications: true,
    color: "green", unread: false, modelSelection: selection, messages: [],
    tasks: ["first", "second"].map((threadId) => ({ threadId, title: threadId, createdAt: 1, modelSelection: selection })) };
  const start = () => ({ ...initialState, bots: [owner], instances: [{ instanceId: "opencode", driverKind: "opencodeGo", displayName: "OpenCode",
    snapshot: { state: "available" as const }, capabilities: { modelVariants: true }, models: { default: selection.model, options: [] } }] });
  const base = (threadId = "first", turnId = "turn-1") => ({ eventId: `${threadId}-${turnId}`, provider: "opencodeGo" as const,
    providerInstanceId: "opencode", threadId, turnId, createdAt: "2026-09-15T12:00:00Z" });
  const run = (state: AppState, event: RuntimeEvent) => reducer(state, { type: "modelVariantRuntime", event });
  const discovery = (variants: ModelVariantState = { options: [{ id: "minimal", label: "Minimal" }], currentValue: "minimal" }, threadId = "first", turnId = "turn-1"): RuntimeEvent =>
    ({ ...base(threadId, turnId), type: "session.model-variants", model: selection.model, variants });

  it("ignores reply and reasoning deltas but still folds model-variant frames", () => {
    const apply = (state: AppState, event: RuntimeEvent) => {
      const action = runtimeFrameAction(event);
      return action ? reducer(state, action) : state;
    };
    let state = apply(start(), { ...base(), type: "turn.started" });
    for (const streamKind of ["assistant_text", "reasoning_text"] as const) {
      const delta: RuntimeEvent = { ...base(), type: "content.delta", streamKind, delta: "partial" };
      expect(runtimeFrameAction(delta)).toBeNull();
      expect(apply(state, delta)).toBe(state);
    }
    state = apply(state, discovery());
    expect(state.modelVariantSessions.first.variants?.currentValue).toBe("minimal");
    state = apply(state, { ...base(), type: "turn.completed", ok: true });
    expect(state.modelVariantSessions.first.acceptingUpdates).toBe(false);
  });

  it("keeps capabilities on their thread, separate from catalog and persisted choices", () => {
    let state = run(start(), { ...base(), type: "turn.started" });
    state = run(state, discovery());
    const first = state.modelVariantSessions.first;
    state = run(state, { ...base("second"), type: "turn.started" });
    state = run(state, discovery({ options: [], currentValue: "default" }, "second"));
    expect(state.modelVariantSessions.first).toEqual(first);
    expect(state.modelVariantSessions.second.variants).toEqual({ options: [], currentValue: "default" });
    expect(state.instances[0].models.options).toEqual([]);
    expect(state.bots).toEqual([owner]);
  });

  it("requires the current turn, account, and model, rejecting stale discoveries and start events", () => {
    expect(run(start(), discovery()).modelVariantSessions).toEqual({});
    let state = run(start(), { ...base(), type: "turn.started" });
    state = run(state, { ...base("first", "turn-2"), createdAt: "2026-09-15T12:00:01Z", type: "turn.started" });
    expect(run(state, { ...base(), type: "turn.started" })).toBe(state);
    expect(run(state, discovery())).toBe(state);
    const valid = discovery(undefined, "first", "turn-2");
    expect(run(state, { ...valid, providerInstanceId: "other" })).toBe(state);
    expect(run(state, { ...valid, type: "session.model-variants", model: "other-model", variants: { options: [] } })).toBe(state);
    expect(run(state, { ...valid, threadId: "missing" })).toBe(state);
    expect(run(state, { ...valid, turnId: undefined })).toBe(state);
    state = run(state, valid);
    expect(state.modelVariantSessions.first.variants?.currentValue).toBe("minimal");
  });

  it("retains the last session choices on completion but refuses late updates", () => {
    let state = run(start(), { ...base(), type: "turn.started" });
    state = run(state, discovery());
    state = run(state, { ...base(), type: "turn.completed", ok: true });
    expect(state.modelVariantSessions.first.variants?.options).toEqual([{ id: "minimal", label: "Minimal" }]);
    expect(run(state, discovery({ options: [] }))).toBe(state);
    state = run(state, { ...base("first", "turn-2"), type: "turn.started", createdAt: "2026-09-15T12:00:01Z" });
    expect(state.modelVariantSessions.first.variants).toBeUndefined();
  });

  it("drops discoveries when a thread changes model, but preserves sibling choices", () => {
    let state = run(start(), { ...base(), type: "turn.started" });
    state = run(state, discovery());
    state = run(state, { ...base("second"), type: "turn.started" });
    state = run(state, discovery(undefined, "second"));
    state = reducer(state, { type: "setModel", botId: owner.id, threadId: "first", selection: { ...selection, model: "other-model", variant: undefined } });
    expect(state.modelVariantSessions.first).toBeUndefined();
    expect(state.modelVariantSessions.second.variants?.currentValue).toBe("minimal");
    expect(state.bots[0].tasks![1].modelSelection).toEqual(selection);
    expect(run(state, discovery())).toBe(state);
  });

  it("accepts capabilities for a background thread while keeping them out of another selected conversation", () => {
    let state = run(start(), { ...base(), type: "turn.started" });
    state = reducer(state, { type: "taskSwitched", bot: { ...owner, threadId: "second" } });
    state = run(state, discovery());
    expect(state.bots[0].threadId).toBe("second");
    expect(state.modelVariantSessions.first.variants?.currentValue).toBe("minimal");
    expect(state.modelVariantSessions.second).toBeUndefined();
  });

  it("clears runtime capabilities on reload while preserving the saved variant", () => {
    let state = run(start(), { ...base(), type: "turn.started" });
    state = run(state, discovery());
    state = reducer(state, { type: "hydrate", bots: [owner], groups: [], computerControl: {} });
    expect(state.modelVariantSessions).toEqual({});
    expect(state.bots[0].tasks![0].modelSelection?.variant).toBe("minimal");
  });
});

describe("live call state", () => {
  const call = { callId: "c1", botId: "b1", threadId: "t1", client: "ios", voice: "marin", startedAt: 1, status: "live" } as const;
  it("starts empty and follows live.call frames", () => {
    expect(initialState.liveCall).toBeNull();
    const live = reducer(initialState, { type: "liveCall", call });
    expect(live.liveCall).toEqual(call);
    const ended = reducer(live, { type: "liveCall", call: { ...call, status: "ended", endReason: "idle" } });
    expect(ended.liveCall?.status).toBe("ended");
    expect(reducer(ended, { type: "liveCall", call: null }).liveCall).toBeNull();
  });

  it("takes a lookup of the line only if no newer frame landed while it was out", () => {
    const since = initialState.liveCallVersion;
    const framed = reducer(initialState, { type: "liveCall", call });
    expect(reducer(framed, { type: "liveCallLookup", call: null, since, seq: 1 })).toBe(framed);
    const fresh = reducer(framed, { type: "liveCallLookup", call: { ...call, status: "ended", endReason: "idle" }, since: framed.liveCallVersion, seq: 2 });
    expect(fresh.liveCall?.status).toBe("ended");
    expect(fresh.liveCallVersion).toBe(framed.liveCallVersion);
  });

  it("never lets an earlier lookup's answer replace a later one's", () => {
    const since = initialState.liveCallVersion;
    const later = reducer(initialState, { type: "liveCallLookup", call, since, seq: 2 });
    expect(later.liveCall).toEqual(call);
    expect(reducer(later, { type: "liveCallLookup", call: null, since, seq: 1 })).toBe(later);
    const inOrder = reducer(reducer(initialState, { type: "liveCallLookup", call: null, since, seq: 1 }), { type: "liveCallLookup", call, since, seq: 2 });
    expect(inOrder.liveCall).toEqual(call);
  });

  it("reads a live.call frame's call, and ignores a frame without one", () => {
    expect(liveCallFromFrame({ kind: "live.call", botId: "b1", threadId: "t1", call })).toEqual({ call });
    expect(liveCallFromFrame({ kind: "live.call", botId: "b1", threadId: "t1", call: null })).toEqual({ call: null });
    expect(liveCallFromFrame({ kind: "live.call", botId: "b1", threadId: "t1" })).toBeNull();
    expect(liveCallFromFrame({ kind: "live.call", call: "c1" })).toBeNull();
    expect(liveCallFromFrame({ kind: "live.call", call: { status: "live" } })).toBeNull();
  });
});

describe("work state frames", () => {
  const owner: Bot = { id: "owner", threadId: "main", name: "Owner", title: "", description: "", notifications: true,
    color: "green", unread: false, modelSelection: { instanceId: "codex", model: "default" }, messages: [], busy: true, work: { kind: "running" },
    tasks: [{ threadId: "main", title: "Main", createdAt: 1, busy: true, work: { kind: "running" } }, { threadId: "side", title: "Side", createdAt: 1, work: { kind: "idle" } }] };
  const apply = (state: AppState, event: RuntimeEvent) => {
    const action = runtimeFrameAction(event);
    return action ? reducer(state, action) : state;
  };
  const frame = (body: Record<string, unknown>, threadId = "main") =>
    ({ eventId: "e", provider: "codex", threadId, createdAt: "2026-11-11T00:00:00Z", ...body }) as RuntimeEvent;

  it("keeps retry and computer-wait frames instead of dropping them", () => {
    const retrying = apply({ ...initialState, bots: [owner] }, frame({ type: "turn.retrying", attempt: 1, delayMs: 1000, reason: "busy" }));
    expect(currentTaskBot(retrying.bots[0]!, "main").work).toEqual({ kind: "retrying", attempt: 2 });
    expect(retrying.bots[0]!.work).toEqual({ kind: "retrying", attempt: 2 });
    const waiting = apply(retrying, frame({ type: "turn.wait_started", resource: "mac", holder: { name: "Patch" } }));
    expect(currentTaskBot(waiting.bots[0]!, "main").work).toEqual({ kind: "waiting-for-computer", holder: "Patch" });
    const back = apply(waiting, frame({ type: "turn.wait_ended", resource: "mac", waitedMs: 1, outcome: "acquired" }));
    expect(currentTaskBot(back.bots[0]!, "main").work).toEqual({ kind: "running" });
  });

  it("leaves other tasks and unchanged states alone", () => {
    const state = { ...initialState, bots: [owner] };
    expect(apply(state, frame({ type: "turn.retrying", attempt: 1, delayMs: 1, reason: "x" }, "side"))).toBe(state);
    expect(apply(state, frame({ type: "turn.wait_ended", resource: "mac", waitedMs: 1, outcome: "acquired" }))).toBe(state);
  });

  it("takes the home's next announcement as the answer", () => {
    const retrying = apply({ ...initialState, bots: [owner] }, frame({ type: "turn.retrying", attempt: 1, delayMs: 1, reason: "x" }));
    const { messages: _messages, ...announced } = { ...owner, work: { kind: "needs-you" as const, what: "Allow?" } };
    const next = reducer(retrying, { type: "botPatched", bot: announced });
    expect(next.bots[0]!.work).toEqual({ kind: "needs-you", what: "Allow?" });
  });
});

describe("a chat's commands left on the dog's computer", () => {
  it("are the open chat's own, never another chat's", () => {
    const command = { id: "job-1", words: "pnpm build", startedAt: 1 };
    const dog = { threadId: "main", computerCommands: [command], tasks: [{ threadId: "main", title: "Main", createdAt: 1 }, { threadId: "side", title: "Side", createdAt: 2, computerCommands: [command] }] } as unknown as Bot;
    expect(currentTaskBot(dog).computerCommands).toBeUndefined();
    expect(currentTaskBot(dog, "side").computerCommands).toEqual([command]);
  });
});
