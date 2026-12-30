// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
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

const tasks = (mainUnread: boolean) => [
  { threadId: "main", title: "Main", createdAt: 1, approvalMode: "ask" as const, unread: mainUnread },
  { threadId: "side", title: "Side", createdAt: 2, approvalMode: "ask" as const },
];
const bot: BotAnnouncement = {
  id: "bot", threadId: "main", name: "Fixture", title: "", description: "",
  notifications: true, unread: false, color: "green",
  modelSelection: { instanceId: "fake", model: "m" },
  tasks: tasks(false),
};
const json = (body: unknown) => Promise.resolve(new Response(JSON.stringify(body)));
const answers: Record<string, unknown> = {
  "/api/instances": { instances: [] },
  "/api/config": {},
  "/api/routines": { routines: [], runs: [] },
  "/api/webhooks": { webhooks: [], attempts: [] },
};
const reads: string[] = [];

const { StoreProvider, useStore } = await import("./store");

let seen!: AppState;
let dispatch!: (action: Action) => void;
function Probe() {
  const store = useStore();
  seen = store.state;
  dispatch = store.dispatch;
  return null;
}
let root: Root;
let cursor = 0;
const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };
const send = async (frame: object) => {
  FixtureEventSource.opened[0]!.send(frame, `run:${++cursor}`);
  await settle();
};

beforeAll(async () => {
  vi.stubGlobal("EventSource", FixtureEventSource);
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  vi.stubGlobal("fetch", (path: string, init?: RequestInit) => {
    if (path.endsWith("/read")) reads.push(`${path} ${String(init?.body ?? "")}`);
    return path.startsWith("/api/bots?") ? json({ bots: [bot], groups: [] }) : json(answers[path] ?? {});
  });
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  flushSync(() => root.render(createElement(StoreProvider, null, createElement(Probe))));
  await settle();
  FixtureEventSource.opened[0]!.send({ kind: "hello", resumed: false, cursor: "run:0" });
  await settle();
});
afterAll(() => {
  root.unmount();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("a chat that a side chat covers", () => {
  it("stays unread when a reply lands in it, and is read on the way back", async () => {
    flushSync(() => dispatch({ type: "select", id: "bot" }));
    flushSync(() => dispatch({ type: "openTask", botId: "bot", threadId: "side" }));
    await settle();
    reads.length = 0;
    await send({ kind: "bot", bot: { ...bot, unread: true, tasks: tasks(true) } });
    expect(reads).toEqual([]);
    expect(seen.bots[0]!.tasks![0]!.unread).toBe(true);
    flushSync(() => dispatch({ type: "closeTask" }));
    await settle();
    expect(reads).toEqual([`/api/bots/bot/read ${JSON.stringify({ threadId: "main" })}`]);
  });
});
