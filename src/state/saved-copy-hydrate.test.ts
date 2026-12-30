// @vitest-environment happy-dom
import { createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { flushSync } from "react-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EDGE_SAVED_COPY_HEADER } from "@/lib/held-thread-check";
import {
  initialState,
  MESSAGE_PAGE_SIZE,
  SNAPSHOT_PATH,
  StoreProvider,
  useStore,
  visibleMessages,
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

const line = (id: string, at: number, parentId: string | null): Message => ({ id, role: "bot", kind: "text", text: id, at, parentId });

const dog = (id: string, messages: Message[], extra: Partial<Bot> = {}): Bot => ({
  id,
  threadId: `t-${id}`,
  name: id,
  title: "",
  description: "",
  notifications: true,
  unread: false,
  color: "green",
  modelSelection: { instanceId: "fake", model: "m" },
  messages,
  activeLeafId: messages.at(-1)?.id,
  ...extra,
});

const all = [line("m1", 1, null), line("m2", 2, "m1"), line("m3", 3, "m2"), line("m4", 4, "m3")];
const threadPath = `/api/threads/t-fern/messages?limit=${MESSAGE_PAGE_SIZE}`;
const longer = Array.from({ length: 8 }, (_, index) => line(`r${index + 1}`, index + 11, index ? `r${index}` : null));
const reedPath = `/api/threads/t-reed/messages?limit=${MESSAGE_PAGE_SIZE}`;
const settle = async () => { for (let i = 0; i < 12; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };

let root: Root | null = null;
let seen!: AppState;
let dispatch!: (action: Action) => void;
let restarting = false;
let reedHeldAsPreview = false;

const answer = (body: unknown, saved: boolean) =>
  new Response(JSON.stringify(body), { headers: saved ? { [EDGE_SAVED_COPY_HEADER]: "2026-01-01T00:00:00.000Z" } : {} });

const savedChats = {
  bots: [
    dog("fern", all.slice(0, 2), { name: "Fern as saved", hasMore: false }),
    dog("moss", [line("n1", 1, null)], { hasMore: false }),
  ],
  groups: [],
  sections: ["Saved section"],
  computerControl: {},
  botQueuedMessages: { "t-fern": [{ queueId: "q1", text: "waiting words" }] },
};

async function openWindow() {
  FixtureEventSource.opened = [];
  vi.stubGlobal("EventSource", FixtureEventSource);
  vi.stubGlobal("fetch", vi.fn(async (path: string) => {
    if (path === SNAPSHOT_PATH) {
      const fern = dog("fern", all.slice(2), { name: "Fern", chiefOfStaff: true, hasMore: true });
      const reed = (rows: Message[]) => (reedHeldAsPreview ? [dog("reed", rows, { hasMore: true })] : []);
      return restarting
        ? answer({ ...savedChats, bots: [...savedChats.bots, ...reed(longer.slice(2, 4))] }, true)
        : answer({ bots: [fern, ...reed(longer.slice(6))], groups: [], sections: [], computerControl: {}, botQueuedMessages: {} }, false);
    }
    if (path === reedPath) {
      const messages = restarting ? longer.slice(0, 4) : longer;
      return answer({ messages, hasMore: false, activeLeafId: messages.at(-1)!.id }, restarting);
    }
    if (path === threadPath) {
      return answer({ messages: restarting ? all.slice(0, 2) : all, hasMore: false, activeLeafId: restarting ? "m2" : "m4" }, restarting);
    }
    if (path === "/api/routines") return answer({ routines: [], runs: [] }, false);
    if (path === "/api/instances") return answer({ instances: [] }, false);
    return answer({}, false);
  }));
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
  await hello();
}

async function hello() {
  FixtureEventSource.opened.at(-1)!.send({ kind: "hello", resumed: false, cursor: "run:1" });
  await settle();
}

const rows = (id: string) => seen.bots.find((bot) => bot.id === id)!.messages.map((message) => message.id);

afterEach(() => {
  root?.unmount();
  root = null;
  restarting = false;
  reedHeldAsPreview = false;
  initialState.bots = [];
  initialState.groups = [];
  initialState.selectedId = "";
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("a saved copy of the chats while the home restarts", () => {
  it("leaves the conversation the window holds as it is and adds only what it did not have", async () => {
    await openWindow();
    expect(rows("fern")).toEqual(["m1", "m2", "m3", "m4"]);

    restarting = true;
    await hello();

    const fern = seen.bots.find((bot) => bot.id === "fern")!;
    expect(rows("fern")).toEqual(["m1", "m2", "m3", "m4"]);
    expect(fern.activeLeafId).toBe("m4");
    expect(fern.name).toBe("Fern");
    expect(rows("moss")).toEqual(["n1"]);
    expect(seen.selectedId).toBe("fern");
    expect(seen.pendingQueued["t-fern"]).toEqual([{ queueId: "q1", text: "waiting words" }]);
  });

  it("fills a window that opens during the restart from the copy", async () => {
    restarting = true;
    await openWindow();

    expect(seen.bots.map((bot) => bot.name)).toEqual(["Fern as saved", "moss"]);
    expect(rows("fern")).toEqual(["m1", "m2"]);
    expect(seen.sections).toEqual(["Saved section"]);
    expect(seen.hydrated).toBe(true);
  });

  it("keeps the saved history on screen for a chat the window held only as a preview", async () => {
    reedHeldAsPreview = true;
    await openWindow();
    const reed = () => seen.bots.find((bot) => bot.id === "reed")!;
    const drawn = () => visibleMessages(reed()).map((message) => message.id);
    expect(drawn()).toEqual(["r7", "r8"]);

    restarting = true;
    await hello();
    flushSync(() => dispatch({ type: "select", id: "reed" }));
    await settle();

    expect(drawn()).toEqual(["r1", "r2", "r3", "r4", "r7", "r8"]);
    expect(reed().activeLeafId).toBe("r8");

    restarting = false;
    await hello();

    expect(drawn()).toEqual(longer.map((message) => message.id));
  });

  it("takes the home's own answer again once it is back", async () => {
    await openWindow();
    restarting = true;
    await hello();
    restarting = false;
    await hello();

    expect(seen.bots.map((bot) => bot.id)).toEqual(["fern"]);
    expect(rows("fern")).toEqual(["m1", "m2", "m3", "m4"]);
    expect(seen.pendingQueued["t-fern"] ?? []).toEqual([]);
  });
});
