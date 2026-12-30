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
const { rowIsQuiet } = await import("@/lib/quiet-runs");

const START = new Date(2026, 4, 4, 9, 0).getTime();
const THREAD = "pickle-thread";

const activity = (id: string, at: number, tool: NonNullable<Message["tool"]>): Message => ({ id, role: "bot", kind: "activity", at: START + at, tool });
const notice = (id: string, at: number, tool: Partial<NonNullable<Message["tool"]>> = {}) => activity(id, at, { name: "notice: Sonnet is answering again.", ok: true, ...tool });
const card = (id: string, at: number, extra: Partial<OptionCardData> = {}): Message => ({
  id, role: "bot", kind: "options", at: START + at,
  card: { requestId: `request-${id}`, tool: "Bash", title: "Approval needed", subtitle: "ls recipes", options: ["Allow", "Deny"], answered: "allow", dismissed: true, ...extra },
});
const ask: Message = { id: "ask", role: "user", kind: "text", at: START, text: "Sort the recipe cards." };
const answer: Message = { id: "answer", role: "bot", kind: "text", at: START + 90, text: "The recipe cards are sorted.", turnTerminal: true };
const chat = (): Message[] => [ask, notice("back", 1), card("listed", 2), card("moved", 3), answer];

const profile = {
  version: 1, requestId: "request-x", botId: "pickle", threadId: THREAD, targetBotId: "pickle", targetName: "Pickle", createdAt: START,
  reason: "The person asked for this title.", changes: { title: "Gardener" }, before: { title: "" }, expectedRevision: "before", undo: { appliedRevision: "after" },
} as OptionCardData["profileRequest"];
const comm = { groupId: "dm-birch", threadId: "dm-birch-thread", withBotId: "birch", withName: "Birch", withColor: "blue" as const, direction: "from" as const };

const EVERY_KIND: Message[] = [
  notice("x", 1),
  activity("x", 1, { name: "recovery: Starting fresh from a summary of this chat.", ok: true }),
  card("x", 1),
  card("x", 1, { answerScope: "always", answeredBy: { via: "call" } as OptionCardData["answeredBy"] }),
  card("x", 1, { answered: "deny" }),
  card("x", 1, { answered: undefined, dismissed: undefined }),
  card("x", 1, { expired: true }),
  card("x", 1, { answered: "resolved" }),
  card("x", 1, { held: "This always asks you first." }),
  card("x", 1, { tool: "update_profile", profileRequest: profile, autoApplied: true }),
  card("x", 1, { tool: "update_profile", profileRequest: profile, autoApplied: true, undone: true }),
  card("x", 1, { tool: "update_profile", profileRequest: profile }),
  card("x", 1, { answered: "answer", tool: undefined, questionRequest: { version: 1, questions: [{ question: "Which shelf?", options: [{ label: "Top" }, { label: "Low" }] }] } as OptionCardData["questionRequest"] }),
  card("x", 1, { requestId: undefined, tool: undefined, answered: "Allow" }),
  card("x", 1, { requestId: undefined, tool: undefined, answered: undefined, dismissed: undefined }),
  card("x", 1, { tool: undefined, takeoverRequest: { step: "Sign in", reason: "sign-in", helpRequestId: "h", status: "waiting" } }),
  notice("x", 1, { name: "notice: Nothing moved for 10 minutes. Continue?", resume: { handoffId: "h" } }),
  notice("x", 1, { name: "notice: 1 without asking", wentAhead: [{ tool: "Bash", action: "ran ls", skipped: "", at: 1 }] }),
  notice("x", 1, { carry: { from: "main", to: "spare" } }),
  activity("x", 1, { name: "error: The reply did not finish.", ok: false }),
  activity("x", 1, { name: "Birch replied", ok: true }),
  { ...activity("x", 1, { name: "Birch replied", ok: true }), comm },
  { ...activity("x", 1, { name: "Opened thread #3 on Birch", ok: true }), threadRef: { botId: "birch", threadId: "t3", title: "Mugs" } },
  { ...activity("x", 1, { name: "FYI", ok: true }), from: { botId: "birch", name: "Birch", color: "blue" }, fyi: { text: "The kettle is on." } },
  { id: "x", role: "bot", kind: "compaction", at: START + 1, compaction: { summary: "Sorted recipes.", firstKeptId: "a", foldedThroughId: "a", tokensBefore: 10, by: "harness" } },
  { id: "x", role: "bot", kind: "routine.run", at: START + 1, text: "Water the plants ran." },
  { id: "x", role: "bot", kind: "text", at: START + 1, text: "Sorting now." },
];

const CONTROLS = 'button, a[href], input, select, textarea, summary, [contenteditable="true"], [role="button"], [role="link"], [role="menu"], [tabindex]:not([tabindex="-1"])';

const pickle = (messages: Message[]): Bot => ({
  id: "pickle", threadId: THREAD, name: "Pickle", title: "", description: "", color: "green",
  notifications: true, unread: false, busy: false, modelSelection: { instanceId: "test", model: "m" },
  messages: messages.map((message, index) => ({ ...message, parentId: messages[index - 1]?.id ?? null })),
  activeLeafId: messages.at(-1)!.id,
  tasks: [{ threadId: THREAD, title: "Thread", createdAt: 1, busy: false, activity: "idle", modelSelection: { instanceId: "test", model: "m" }, approvalMode: "ask" }],
});

let container: HTMLDivElement;
let root: Root;
const requests = vi.fn((_url: unknown, _init?: RequestInit) => new Promise<Response>(() => {}));
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

async function draw(messages: Message[], focusMessage: AppState["focusMessage"] = null) {
  const bot = pickle(messages);
  const state: AppState = {
    ...initialState, connected: true, selectedId: bot.id, bots: [bot], focusMessage,
    instances: [{ instanceId: "test", driverKind: "codex", displayName: "Test", snapshot: { state: "available" } } as InstanceInfo],
  };
  const value = { state, dispatch: vi.fn(), flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} };
  flushSync(() => root.render(createElement(BotEditorStore, { value, children: createElement(ChatView, { bot }) })));
  await settle();
}

const lines = () => [...document.querySelectorAll<HTMLButtonElement>('[data-quiet-line="run"] button')];
const expanded = () => lines().map((line) => line.getAttribute("aria-expanded"));
const rows = () => [...document.querySelectorAll("[data-mid]")].map((row) => row.getAttribute("data-mid"));
const rowOf = (id: string) => document.querySelector<HTMLElement>(`[data-mid="${id}"]`);
const press = async (element: HTMLElement) => {
  flushSync(() => element.click());
  await settle();
};
const hold = async (element: Element) => {
  flushSync(() => element.dispatchEvent(new MouseEvent("mousedown", { bubbles: true })));
  await settle();
};

beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(START + 3_600_000);
});
beforeEach(() => {
  vi.stubGlobal("fetch", requests);
  requests.mockClear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  root.unmount();
  container.remove();
});
afterAll(() => {
  forgetNativeRuns();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("a run of quiet rows in a dog's chat", () => {
  it("is one line that opens in place to the same rows and closes again", async () => {
    await draw(chat());
    expect(lines().map((line) => [line.textContent, line.getAttribute("aria-expanded")])).toEqual([["3 updates", "false"]]);
    expect(rows()).toEqual(["ask", "quiet:back", "answer"]);
    expect(container.textContent).not.toContain("Sonnet is answering again.");

    await press(lines()[0]!);
    expect(expanded()).toEqual(["true"]);
    expect(rows()).toEqual(["ask", "quiet:back", "back", "listed", "moved", "answer"]);
    expect(container.textContent).toContain("Sonnet is answering again.");
    expect(rowOf("listed")!.querySelector("[data-approval-settled]")!.textContent).toBe("You allowed Pickle to run a command");

    await press(lines()[0]!);
    expect(rows()).toEqual(["ask", "quiet:back", "answer"]);
  });

  it("opens by itself around the row a search or a jump lands on, and stays open", async () => {
    const focus = { threadId: THREAD, messageId: "listed", nonce: 1, consumed: false };
    await draw(chat(), focus);
    expect(expanded()).toEqual(["true"]);
    expect(rows()).toContain("listed");
    await draw(chat(), { ...focus, consumed: true });
    expect(expanded()).toEqual(["true"]);
  });

  it("keeps an opened run open while rows arrive", async () => {
    await draw(chat());
    await press(lines()[0]!);
    await draw([...chat(), notice("later", 91), card("last", 92), { ...answer, id: "done", at: START + 93 }]);
    expect(expanded()).toEqual(["true", "false"]);
    expect(rows()).toContain("moved");
  });

  it("keeps every row of an opened run in sight when the person comes back to the window", async () => {
    localStorage.clear();
    const focused = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const seen = [ask, notice("back", 1), card("listed", 2), card("moved", 3)];
    await draw(seen);
    await press(lines()[0]!);

    focused.mockReturnValue(false);
    await draw([...seen, card("fourth", 4), card("fifth", 5), { ...answer, id: "done", at: START + 6 }]);
    expect(expanded()).toEqual(["true"]);

    focused.mockReturnValue(true);
    flushSync(() => window.dispatchEvent(new Event("focus")));
    await settle();
    expect(expanded()).toEqual(["true", "true"]);
    expect(rows()).toEqual(["ask", "quiet:back", "back", "listed", "moved", "quiet:fourth", "fourth", "fifth", "done"]);

    await press(lines()[1]!);
    expect(expanded()).toEqual(["true", "false"]);
    expect(rows()).toEqual(["ask", "quiet:back", "back", "listed", "moved", "quiet:fourth", "done"]);
    focused.mockRestore();
  });
});

describe("a row the person is using", () => {
  const offer = notice("offer", 2, { name: "notice: Nothing moved for 10 minutes. Continue?", resume: { handoffId: "h" } });
  const next = [card("moved", 3), answer];

  it("stays in sight after its button is pressed and the row turns quiet", async () => {
    await draw([ask, notice("back", 1), offer]);
    await press(rowOf("offer")!.querySelector("button")!);
    expect(requests.mock.calls.some(([url]) => String(url).endsWith("/api/handoffs/h/continue"))).toBe(true);

    await draw([ask, notice("back", 1), notice("offer", 2), ...next]);
    expect(rows()).toEqual(["ask", "back", "offer", "moved", "answer"]);
  });

  it("stays in sight while the person holds it and the next row arrives", async () => {
    await draw([ask, notice("back", 1)]);
    await hold(rowOf("back")!.querySelector('[role="status"]')!);

    await draw([ask, notice("back", 1), card("listed", 2), ...next]);
    expect(rows()).toEqual(["ask", "back", "quiet:listed", "answer"]);
  });

  it("folds when nobody touched it", async () => {
    await draw([ask, notice("back", 1)]);
    await draw([ask, notice("back", 1), card("listed", 2), ...next]);
    expect(rows()).toEqual(["ask", "quiet:back", "answer"]);
  });

  it("does not split a run the person opened and pressed inside", async () => {
    await draw(chat());
    await press(lines()[0]!);
    await hold(rowOf("listed")!.firstElementChild!);
    await draw([...chat(), notice("later", 91)]);
    expect(expanded()).toEqual(["true"]);
    await press(lines()[0]!);
    expect(rows()).toEqual(["ask", "quiet:back", "answer", "later"]);
  });
});

describe("what the rule folds against what each row draws", () => {
  it("never folds a row that draws something to press or focus", async () => {
    const withControls: number[] = [];
    const folding: number[] = [];
    for (const [index, message] of EVERY_KIND.entries()) {
      await draw([ask, message, answer]);
      const row = rowOf("x");
      if (rowIsQuiet(message)) {
        folding.push(index);
        expect({ index, drawn: Boolean(row?.textContent), controls: row?.querySelectorAll(CONTROLS).length }).toEqual({ index, drawn: true, controls: 0 });
      }
      if (row?.querySelector(CONTROLS)) withControls.push(index);
    }
    expect(folding).toEqual([0, 1, 2, 3]);
    expect(withControls.length).toBeGreaterThan(8);
    expect(withControls.filter((index) => folding.includes(index))).toEqual([]);
  });
});
