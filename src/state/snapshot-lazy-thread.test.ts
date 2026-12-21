// @vitest-environment happy-dom
import { createElement, type Dispatch } from "react";
import { createRoot, type Root } from "react-dom/client";
import { flushSync } from "react-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  botReconcilePath,
  initialState,
  mergeHydratedThread,
  MESSAGE_PAGE_SIZE,
  needsFullThread,
  SNAPSHOT_PATH,
  StoreProvider,
  useStore,
  type Action,
  type AppState,
  type Bot,
  type Message,
} from "./store";

class FixtureEventSource {
  static opened: FixtureEventSource[] = [];
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null = null;
  constructor() { FixtureEventSource.opened.push(this); }
  send(frame: object, id = "run:1") { this.onmessage?.({ data: JSON.stringify(frame), lastEventId: id }); }
  close() {}
}

const msg = (id: string, text: string, at: number, extra: Partial<Message> = {}): Message => ({
  id,
  role: "bot",
  kind: "text",
  text,
  at,
  ...extra,
});

const dog = (id: string, threadId: string, messages: Message[], extra: Partial<Bot> = {}): Bot => ({
  id,
  threadId,
  name: id,
  title: "",
  description: "",
  notifications: true,
  unread: false,
  color: "green",
  modelSelection: { instanceId: "fake", model: "m" },
  messages,
  ...extra,
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const settle = async () => { for (let i = 0; i < 12; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };

let root: Root | null = null;

afterEach(() => {
  root?.unmount();
  root = null;
  initialState.bots = [];
  initialState.groups = [];
  initialState.selectedId = "";
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("lazy thread hydration and single-bot reconcile", () => {
  it("builds a single-bot metadata reconcile path with messages=0", () => {
    expect(botReconcilePath("bot-1")).toBe("/api/bots?messages=0&bot=bot-1");
    expect(botReconcilePath("bot/a b")).toBe("/api/bots?messages=0&bot=bot%2Fa%20b");
  });

  it("identifies preview threads that need full transcript loading", () => {
    expect(needsFullThread({ messages: [msg("m1", "hi", 1)], hasMore: false })).toBe(false);
    expect(needsFullThread({ messages: [msg("m1", "hi", 1)], hasMore: true })).toBe(true);
    expect(needsFullThread({
      messages: [{ id: "a1", role: "bot", kind: "activity", at: 1, tool: { name: "Bash", ok: true } }],
      hasMore: false,
    })).toBe(true);
  });

  it("merges fetched full transcripts while preserving live arrivals and optimistic sends, and drops stale cached previews", () => {
    const brief1 = { id: "a1", role: "bot" as const, kind: "activity" as const, at: 2, tool: { name: "Bash", ok: true } };
    const full1 = { id: "a1", role: "bot" as const, kind: "activity" as const, at: 2, tool: { name: "Bash", ok: true, input: "ls", output: "ok" } };
    const m0 = msg("m0", "old", 1);
    const m2 = msg("m2", "reply", 3);
    const live = msg("m3", "live", 4);
    const opt = msg("optimistic-s1", "sending", 5, { role: "user", sendId: "s1" });

    expect(mergeHydratedThread([brief1, m2, live, opt], [m0, full1, m2])).toEqual([m0, full1, m2, live, opt]);
    expect(mergeHydratedThread([msg("stale-1", "stale", 1), opt], [msg("fresh-1", "fresh", 10)])).toEqual([msg("fresh-1", "fresh", 10), opt]);
    expect(mergeHydratedThread([msg("fresh-2", "live-same-ms", 10)], [msg("fresh-1", "fresh", 10)])).toEqual([msg("fresh-1", "fresh", 10), msg("fresh-2", "live-same-ms", 10)]);
  });

  it("hydrates the workspace from the brief snapshot and lazy-loads full threads only when selected", async () => {
    FixtureEventSource.opened = [];
    vi.stubGlobal("EventSource", FixtureEventSource);
    const chiefPreview = dog("chief", "t-chief", [msg("c200", "latest chief", 200)], { chiefOfStaff: true, hasMore: true });
    const otherPreview = dog("other", "t-other", [msg("o200", "latest other", 200)], { hasMore: true });
    const tinyDog = dog("tiny", "t-tiny", [msg("y1", "only line", 10)], { hasMore: false });

    const requests = vi.fn(async (path: string) => {
      if (path === SNAPSHOT_PATH) return json({ bots: [chiefPreview, otherPreview, tinyDog], groups: [], sections: [], computerControl: {} });
      if (path === "/api/routines") return json({ routines: [], runs: [] });
      if (path === "/api/instances") return json({ instances: [] });
      if (path === "/api/config") return json({});
      if (path === `/api/threads/t-chief/messages?limit=${MESSAGE_PAGE_SIZE}`) {
        return json({ messages: [msg("c1", "first chief", 1), msg("c200", "latest chief", 200)], hasMore: false, activeLeafId: "c200" });
      }
      if (path === `/api/threads/t-other/messages?limit=${MESSAGE_PAGE_SIZE}`) {
        return json({ messages: [msg("o1", "first other", 1), msg("o200", "latest other", 200)], hasMore: false, activeLeafId: "o200" });
      }
      return json({});
    });
    vi.stubGlobal("fetch", requests);

    let seen!: AppState;
    let dispatch!: Dispatch<Action>;
    function Probe() {
      const store = useStore();
      seen = store.state;
      dispatch = store.dispatch;
      return null;
    }

    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    flushSync(() => root!.render(createElement(StoreProvider, null, createElement(Probe))));
    await settle();
    FixtureEventSource.opened.at(-1)!.send({ kind: "hello", resumed: false, cursor: "run:1" }, "run:1");
    await settle();

    const called = () => requests.mock.calls.map(([path]) => String(path));
    expect(called()).toContain(SNAPSHOT_PATH);
    expect(called()).toContain(`/api/threads/t-chief/messages?limit=${MESSAGE_PAGE_SIZE}`);
    expect(called()).not.toContain(`/api/threads/t-other/messages?limit=${MESSAGE_PAGE_SIZE}`);
    expect(called()).not.toContain(`/api/threads/t-tiny/messages?limit=${MESSAGE_PAGE_SIZE}`);
    expect(seen.bots.find((b) => b.id === "chief")?.messages.map((m) => m.id)).toEqual(["c1", "c200"]);
    expect(seen.bots.find((b) => b.id === "other")?.messages.map((m) => m.id)).toEqual(["o200"]);
    expect(seen.previewThreads["t-chief"]).toBeUndefined();
    expect(seen.previewThreads["t-other"]).toBe(true);
    expect(seen.previewThreads["t-tiny"]).toBeUndefined();

    flushSync(() => dispatch({ type: "select", id: "tiny" }));
    await settle();
    expect(called()).not.toContain(`/api/threads/t-tiny/messages?limit=${MESSAGE_PAGE_SIZE}`);

    flushSync(() => dispatch({ type: "select", id: "other" }));
    await settle();
    expect(called()).toContain(`/api/threads/t-other/messages?limit=${MESSAGE_PAGE_SIZE}`);
    expect(seen.bots.find((b) => b.id === "other")?.messages.map((m) => m.id)).toEqual(["o1", "o200"]);
    expect(seen.previewThreads["t-other"]).toBeUndefined();
  });
});
