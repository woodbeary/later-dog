// @vitest-environment happy-dom
import { createElement, type Dispatch } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ServerFrame } from "../../shared/wire";
import { admissionReceipt } from "../../deploy/laterdog/home/src/edge-admission.ts";
import type { Action, AppState, BotAnnouncement } from "./store";

class FixtureEventSource {
  static opened: FixtureEventSource[] = [];
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId?: string }) => void) | null = null;
  constructor(readonly url: string) { FixtureEventSource.opened.push(this); }
  close() {}
  send(frame: object, id?: string) { this.onmessage?.({ data: JSON.stringify(frame), lastEventId: id }); }
}

const bot: BotAnnouncement = {
  id: "bot", threadId: "thread", name: "task", title: "", description: "",
  notifications: true, unread: false, color: "green",
  modelSelection: { instanceId: "claude", model: "opus" },
  tasks: [{ threadId: "thread", title: "Thread", createdAt: 1, approvalMode: "ask" }],
};
const peripherals: Record<string, unknown> = {
  "/api/instances": { instances: [] },
  "/api/config": {},
  "/api/routines": { routines: [], runs: [] },
  "/api/webhooks": { webhooks: [], attempts: [] },
  "/api/helpers": { helpers: {} },
};
const emptyHome = { bots: [{ ...bot, messages: [] }], groups: [], botQueuedMessages: {} };

const { StoreProvider, useStore } = await import("./store");

const SEND_ID = "16ad32e8-6741-4b0e-8c0c-713061d7833b";
const WORDS = "hii";

let seen!: AppState;
let dispatch!: Dispatch<Action>;
function Probe() {
  const store = useStore();
  seen = store.state;
  dispatch = store.dispatch;
  return null;
}
let root: Root | null = null;
let cursor = 0;
const settle = async () => { for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };
const frame = async (value: object) => {
  FixtureEventSource.opened.at(-1)!.send(value, `run:${++cursor}`);
  await settle();
};
const reconnect = () => frame({ kind: "hello", resumed: false, cursor: `run:${cursor}` });

interface Home {
  chats: unknown;
  answer: () => Response | Promise<Response>;
}

async function mount(home: Home) {
  FixtureEventSource.opened = [];
  vi.stubGlobal("EventSource", FixtureEventSource);
  vi.stubGlobal("fetch", vi.fn(async (path: string, init?: RequestInit) => {
    if (path === "/api/bots/bot/messages" && init?.method === "POST") return home.answer();
    if (path.startsWith("/api/bots?")) return new Response(JSON.stringify(home.chats));
    if (path.startsWith("/api/held-sends")) return new Response(JSON.stringify({ held: [], dropped: [] }));
    return new Response(JSON.stringify(peripherals[path] ?? {}));
  }));
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  flushSync(() => root!.render(createElement(StoreProvider, null, createElement(Probe))));
  await settle();
  await reconnect();
}

const send = async () => {
  flushSync(() => dispatch({ type: "send", botId: "bot", threadId: "thread", text: WORDS, sendId: SEND_ID }));
  await settle();
};
const deferred = () => {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>((done) => { resolve = done; });
  return { promise, resolve };
};
const queuedAnswer = (queueId: string) => new Response(JSON.stringify({ ok: true, queued: true, queueId, threadId: "thread", reason: "capacity" }), { status: 200 });
const homeLine = (extra: Record<string, unknown> = {}) => ({ id: "acf4480d", role: "user", kind: "text", text: WORDS, at: 5, sendId: SEND_ID, ...extra });
const linesFor = () => seen.bots[0]!.messages.filter((message) => message.sendId === SEND_ID).map((message) => message.id);

afterEach(() => {
  root?.unmount();
  root = null;
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("a queued row leaves the list once its message is in the chat", () => {
  it("shows a send the edge admitted in the chat, never in the queued list, and the home's line takes its place", async () => {
    await mount({ chats: emptyHome, answer: () => admissionReceipt({ id: `e-${SEND_ID}` }, "thread") });
    await send();
    expect(seen.pendingQueued.thread).toBeUndefined();
    expect(linesFor()).toEqual([`optimistic-${SEND_ID}`]);

    await frame({ kind: "message", threadId: "thread", message: homeLine() } as ServerFrame);
    expect(seen.pendingQueued.thread).toBeUndefined();
    expect(linesFor()).toEqual(["acf4480d"]);
  });

  it("moves an edge-admitted send from the chat to the queued list when the home queues it, and clears it when it lands", async () => {
    await mount({ chats: emptyHome, answer: () => admissionReceipt({ id: `e-${SEND_ID}` }, "thread") });
    await send();
    await frame({ kind: "bot.queued", queues: { thread: [{ queueId: "home-q1", text: WORDS, sendId: SEND_ID }] } } as ServerFrame);
    expect(seen.pendingQueued.thread).toEqual([{ queueId: "home-q1", text: WORDS, sendId: SEND_ID }]);
    expect(linesFor()).toEqual([]);

    await frame({ kind: "message", threadId: "thread", message: homeLine({ queueId: "home-q1" }) } as ServerFrame);
    await frame({ kind: "bot.queued", queues: {} } as ServerFrame);
    expect(seen.pendingQueued.thread).toBeUndefined();
    expect(linesFor()).toEqual(["acf4480d"]);
  });

  it("adds no row when the home's queued answer arrives after the message is already in the chat", async () => {
    const answer = deferred();
    await mount({ chats: emptyHome, answer: () => answer.promise });
    await send();
    await frame({ kind: "bot.queued", queues: {} } as ServerFrame);
    await frame({ kind: "message", threadId: "thread", message: homeLine({ queueId: "home-q1" }) } as ServerFrame);
    answer.resolve(queuedAnswer("home-q1"));
    await settle();
    expect(seen.pendingQueued.thread).toBeUndefined();
    expect(linesFor()).toEqual(["acf4480d"]);
  });

  it("adds no row when the queued answer arrives after a line that carries only its sendId", async () => {
    const answer = deferred();
    await mount({ chats: emptyHome, answer: () => answer.promise });
    await send();
    await frame({ kind: "message", threadId: "thread", message: homeLine() } as ServerFrame);
    answer.resolve(queuedAnswer("home-q1"));
    await settle();
    expect(seen.pendingQueued.thread).toBeUndefined();
  });

  it("adds no row when the queued answer arrives after a refresh that already shows the message", async () => {
    const answer = deferred();
    const home = { chats: emptyHome as unknown, answer: () => answer.promise };
    await mount(home);
    await send();
    home.chats = { ...emptyHome, bots: [{ ...bot, messages: [homeLine({ queueId: "home-q1" })], activeLeafId: "acf4480d" }] };
    await reconnect();
    answer.resolve(queuedAnswer("home-q1"));
    await settle();
    expect(seen.pendingQueued.thread).toBeUndefined();
  });

  it("adds no row when the home listed the message and then reported its queue empty before the answer arrived", async () => {
    const answer = deferred();
    await mount({ chats: emptyHome, answer: () => answer.promise });
    await send();
    await frame({ kind: "bot.queued", queues: { thread: [{ queueId: "home-q1", text: WORDS, sendId: SEND_ID }] } } as ServerFrame);
    await frame({ kind: "bot.queued", queues: {} } as ServerFrame);
    answer.resolve(queuedAnswer("home-q1"));
    await settle();
    expect(seen.pendingQueued.thread).toBeUndefined();
  });

  it("clears a row from the answer when the home's line carries only its sendId", async () => {
    await mount({ chats: emptyHome, answer: () => queuedAnswer("home-q1") });
    await send();
    expect(seen.pendingQueued.thread).toEqual([expect.objectContaining({ queueId: "home-q1", text: WORDS })]);

    await frame({ kind: "message", threadId: "thread", message: homeLine() } as ServerFrame);
    expect(seen.pendingQueued.thread).toBeUndefined();
  });

  it("clears a row on a refresh whose chat holds a line with the row's sendId", async () => {
    const home = { chats: emptyHome as unknown, answer: () => queuedAnswer("home-q1") };
    await mount(home);
    await send();
    expect(seen.pendingQueued.thread).toHaveLength(1);

    home.chats = { ...emptyHome, bots: [{ ...bot, messages: [homeLine()], activeLeafId: "acf4480d" }], botQueuedMessages: { thread: [{ queueId: "home-q1", text: WORDS, sendId: SEND_ID }] } };
    await reconnect();
    expect(seen.pendingQueued.thread).toBeUndefined();
  });
});
