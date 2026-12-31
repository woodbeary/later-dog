// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppState, Bot, InstanceInfo, Message, OptionCardData } from "@/state/store";

vi.mock("./DesktopCapabilities", async (importOriginal) => ({
  ...await importOriginal<typeof import("./DesktopCapabilities")>(),
  useDesktopCapabilities: () => ({ capabilities: { dictation: { available: false }, host: { packaged: true, platform: "other" }, localComputer: { available: false } }, ready: true }),
}));
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("@/lib/cloud-guest", () => ({ useCanWriteIn: () => true }));
vi.mock("./ModelPicker", () => ({ ModelPicker: () => null }));

const { ChatView } = await import("./ChatView");
const { BotEditorStore, initialState } = await import("@/state/store");
const { forgetNativeRuns } = await import("@/lib/native-runs-state");

const START = new Date(2026, 4, 4, 9, 0).getTime();
const THREAD = "pickle-thread";
const ROW = 40;
const VIEW = 400;

const said = (id: string): Message => ({ id, role: "bot", kind: "text", at: START, text: `Row ${id}`, turnTerminal: true });
const quiet = (id: string, extra: Partial<OptionCardData> = {}): Message => ({
  id, role: "bot", kind: "options", at: START,
  card: { requestId: `request-${id}`, tool: "Bash", title: "Approval needed", subtitle: "ls recipes", options: ["Allow", "Deny"], answered: "allow", dismissed: true, ...extra },
});
const several = (prefix: string, count: number) => Array.from({ length: count }, (_, index) => said(`${prefix}${index}`));
const older = several("h", 4);
const filled = several("m", 5);
const newer = several("t", 28);

const pickle = (messages: Message[]): Bot => ({
  id: "pickle", threadId: THREAD, name: "Pickle", title: "", description: "", color: "green",
  notifications: true, unread: false, busy: false, modelSelection: { instanceId: "test", model: "m" },
  messages: messages.map((message, index) => ({ ...message, parentId: messages[index - 1]?.id ?? null })),
  activeLeafId: messages.at(-1)!.id,
  tasks: [{ threadId: THREAD, title: "Thread", createdAt: 1, busy: false, activity: "idle", modelSelection: { instanceId: "test", model: "m" }, approvalMode: "ask" }],
});

const resizeObservers = new Set<FakeResizeObserver>();

class FakeResizeObserver {
  readonly targets = new Set<Element>();
  constructor(readonly run: ResizeObserverCallback) {
    resizeObservers.add(this);
  }
  observe(target: Element) {
    this.targets.add(target);
  }
  unobserve(target: Element) {
    this.targets.delete(target);
  }
  disconnect() {
    resizeObservers.delete(this);
  }
}

let container: HTMLDivElement;
let root: Root;
let paintedHeight = 0;
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

const scroller = () => document.querySelector<HTMLElement>(".glass-scroller")!;
const transcript = () => document.querySelector<HTMLElement>('[role="log"]')!;
const wrappers = () => [...transcript().children].filter((child): child is HTMLElement => child.hasAttribute("data-mid"));
const wrapperOf = (id: string) => wrappers().find((wrapper) => wrapper.getAttribute("data-mid") === id)!;
const topOf = (id: string) => wrapperOf(id).lastElementChild!.getBoundingClientRect().top;

const rect = (top: number, height: number) => ({ top, bottom: top + height, height, left: 0, right: 0, width: 0, x: 0, y: top }) as DOMRect;

function fakeBox(this: Element): DOMRect {
  if (this.classList.contains("glass-scroller")) return rect(0, VIEW);
  const wrapper = this.parentElement;
  const index = wrapper?.lastElementChild === this ? wrappers().indexOf(wrapper) : -1;
  return index < 0 ? rect(0, 0) : rect(index * ROW - scroller().scrollTop, ROW);
}

async function paint() {
  await settle();
  const height = wrappers().length * ROW;
  if (height === paintedHeight) return;
  paintedHeight = height;
  const before = scroller().scrollTop;
  for (const observer of resizeObservers) if (observer.targets.has(transcript())) observer.run([], observer);
  if (scroller().scrollTop !== before) scroller().dispatchEvent(new Event("scroll"));
}

async function draw(messages: Message[]) {
  const bot = pickle(messages);
  const state: AppState = {
    ...initialState, connected: true, selectedId: bot.id, bots: [bot],
    instances: [{ instanceId: "test", driverKind: "codex", displayName: "Test", snapshot: { state: "available" } } as InstanceInfo],
  };
  const value = { state, dispatch: vi.fn(), flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} };
  flushSync(() => root.render(createElement(BotEditorStore, { value, children: createElement(ChatView, { bot }) })));
  Object.defineProperties(scroller(), {
    scrollHeight: { configurable: true, get: () => wrappers().length * ROW },
    clientHeight: { configurable: true, get: () => VIEW },
  });
  await paint();
}

function readFrom(id: string) {
  flushSync(() => scroller().dispatchEvent(new WheelEvent("wheel", { deltaY: -1, bubbles: true })));
  scroller().scrollTop = wrappers().indexOf(wrapperOf(id)) * ROW;
  scroller().dispatchEvent(new Event("scroll"));
  expect(topOf(id)).toBe(0);
}

async function open(line: string) {
  flushSync(() => wrapperOf(line).querySelector("button")!.click());
  await paint();
}

beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(START + 3_600_000);
});
beforeEach(() => {
  vi.stubGlobal("fetch", () => new Promise<Response>(() => {}));
  vi.stubGlobal("ResizeObserver", FakeResizeObserver);
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(fakeBox);
  vi.spyOn(document, "hasFocus").mockReturnValue(true);
  localStorage.clear();
  paintedHeight = 0;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  root.unmount();
  container.remove();
  resizeObservers.clear();
  vi.restoreAllMocks();
});
afterAll(() => {
  forgetNativeRuns();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("the place of a reader far up when folding changes what stands for their row", () => {
  it("holds when their row folds into a line with older rows", async () => {
    await draw([...older, quiet("k1"), ...newer]);
    readFrom("k1");

    await draw([...older, ...filled, quiet("m5"), quiet("k1"), ...newer]);
    expect([topOf("quiet:m5"), topOf("t0")]).toEqual([0, ROW]);
  });

  it("holds when their line gains older rows and takes a new name", async () => {
    await draw([...older, quiet("k1"), quiet("k2"), ...newer]);
    readFrom("quiet:k1");

    await draw([...older, ...filled, quiet("m5"), quiet("k1"), quiet("k2"), ...newer]);
    expect([topOf("quiet:m5"), topOf("t0")]).toEqual([0, ROW]);
  });

  it("holds when their row joins the line above it as a newer row", async () => {
    await draw([...older, quiet("j1"), quiet("j2"), quiet("k1", { answered: undefined, dismissed: undefined }), ...newer]);
    readFrom("k1");

    await draw([...older, quiet("j1"), quiet("j2"), quiet("k1"), ...newer]);
    expect([topOf("quiet:j1"), topOf("t0")]).toEqual([0, ROW]);
  });

  it("holds on the first row when their line splits", async () => {
    await draw([...older, quiet("k1"), quiet("k2"), quiet("k3"), ...newer]);
    readFrom("quiet:k1");

    await draw([...older, ...filled, quiet("k1", { expired: true }), quiet("k2"), quiet("k3"), ...newer]);
    expect([topOf("k1"), topOf("quiet:k2")]).toEqual([0, ROW]);
  });

  it("holds on the first row when their line unfolds into its rows", async () => {
    await draw([...older, quiet("k1"), quiet("k2"), ...newer]);
    readFrom("quiet:k1");

    await draw([...older, ...filled, quiet("k1"), quiet("k2", { answered: "deny" }), ...newer]);
    expect([topOf("k1"), topOf("k2")]).toEqual([0, ROW]);
  });

  it("stays on the line when they open one their row folded into without changing the height", async () => {
    await draw([...older, quiet("k1"), ...newer]);
    readFrom("k1");

    const height = paintedHeight;
    await draw([...older, quiet("m5"), quiet("k1"), ...newer]);
    expect([paintedHeight, topOf("quiet:m5")]).toEqual([height, 0]);

    await open("quiet:m5");
    expect([topOf("quiet:m5"), topOf("m5")]).toEqual([0, ROW]);
  });

  it("keeps their open line in place, not one of its rows, when it gains older rows", async () => {
    await draw([...older, quiet("k1"), quiet("k2"), ...newer]);
    await open("quiet:k1");
    readFrom("quiet:k1");

    await draw([...older, ...filled, quiet("m5"), quiet("k1"), quiet("k2"), ...newer]);
    expect([topOf("quiet:m5"), topOf("m5")]).toEqual([0, ROW]);
  });

  it("keeps their row in an open line in place when older rows arrive above the line", async () => {
    await draw([...older, quiet("k1"), quiet("k2"), ...newer]);
    await open("quiet:k1");
    readFrom("k2");

    await draw([...older, ...filled, quiet("k1"), quiet("k2"), ...newer]);
    expect(topOf("k2")).toBe(0);
  });
});
