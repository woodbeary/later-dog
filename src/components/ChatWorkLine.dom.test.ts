// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Bot } from "@/state/store";
import type { NativeRun } from "../../shared/native-runs";
import type { LiveStep } from "../../shared/step-words";
import { ChatWorkLine } from "./TurnPresence";
import { closeWorkPanel, useWorkPanel } from "@/lib/work-panel";
import { forgetNativeRuns, receiveNativeRun } from "@/lib/native-runs-state";
import { STEADY_LINE } from "@/lib/steady-line";

let root: Root;
let host: HTMLDivElement;
let opened: unknown = null;
function PanelProbe() {
  opened = useWorkPanel();
  return null;
}

const bot = { id: "juniper", threadId: "jt", name: "Juniper", color: "green", busy: true, messages: [] } as unknown as Bot;
const run = (fields: Partial<NativeRun> = {}): NativeRun => ({
  id: "run-1", threadId: "jt", turnId: "turn-1", botId: "juniper", provider: "fake", revision: 1, startedAt: 0, state: "running",
  observation: "live", actors: [{ id: "parent", kind: "parent", label: "Juniper", state: "running", startedAt: 0 }],
  activityCount: 2, failureCount: 0, limitations: [],
  currentActivity: { id: "act-3", actorId: "parent", kind: "tool", label: "Bash", state: "running", startedAt: 0 },
  ...fields,
});

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", () => new Promise(() => {}));
  vi.useFakeTimers({ now: 0 });
  forgetNativeRuns();
  closeWorkPanel();
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.useRealTimers(); vi.unstubAllGlobals(); });

const draw = (props: Partial<Parameters<typeof ChatWorkLine>[0]> = {}) => act(() => root.render(createElement("div", null,
  createElement(ChatWorkLine, { bot, working: true, onOpenDog: () => {}, ...props }),
  createElement(PanelProbe),
)));

it("says the live step's phrase, the same words the panel's live row and the sidebar take from it", () => {
  const live = run();
  receiveNativeRun(live);
  draw();
  expect(host.querySelector("[data-work-line-phrase]")?.textContent).toBe("Running a command");
  expect(host.querySelector("[data-work-line]")?.textContent).toBe("Running a command");
});

it("keeps the phrase while the step id stays and adds the age at one minute", () => {
  receiveNativeRun(run());
  draw();
  const phrase = host.querySelector("[data-work-line-phrase]")?.textContent;
  act(() => { vi.advanceTimersByTime(59_000); });
  receiveNativeRun(run({ revision: 2, lastActivityAt: 59_000 }));
  draw();
  expect(host.querySelector("[data-work-line-phrase]")?.textContent).toBe(phrase);
  expect(host.querySelector("[data-work-line]")?.textContent).not.toContain("for");
  act(() => { vi.advanceTimersByTime(1_000); });
  expect(host.querySelector("[data-work-line]")?.textContent).toBe(`${phrase} · for 1 min`);
});

it("opens the panel at what the dog is doing, and at its side jobs from the side jobs", () => {
  receiveNativeRun(run({ actors: [
    { id: "parent", kind: "parent", label: "Juniper", state: "running", startedAt: 0 },
    { id: "bg1", parentId: "parent", kind: "task", label: "Check", state: "running", startedAt: 0, background: true },
    { id: "bg2", parentId: "parent", kind: "task", label: "Look", state: "running", startedAt: 0, background: true },
  ] }));
  draw();
  const sideJobs = host.querySelector<HTMLButtonElement>("[data-work-line-side-jobs]")!;
  expect(sideJobs.textContent).toBe(" · 2 side jobs");
  act(() => sideJobs.click());
  expect(opened).toEqual({ kind: "side-jobs", threadId: "jt" });
  act(() => host.querySelector<HTMLButtonElement>("[data-work-line] button")!.click());
  expect(opened).toEqual({ kind: "work", threadId: "jt" });
});

it("opens the helper's chat when a helper needs an answer", () => {
  const onOpenDog = vi.fn();
  draw({ bot: { ...bot, work: { kind: "waiting-on-dog", dogs: [{ id: "otis", name: "Otis", ask: "Which photo?" }] } } as Bot, onOpenDog });
  const line = host.querySelector<HTMLButtonElement>("[data-work-line] button")!;
  expect(line.textContent).toBe("Otis needs your answer");
  act(() => line.click());
  expect(onOpenDog).toHaveBeenCalledWith("otis");
  expect(opened).toBeNull();
});

it("shows nothing when the dog is not working", () => {
  receiveNativeRun(run());
  draw({ working: false });
  expect(host.querySelector("[data-work-line]")).toBeNull();
});

it("acts out the turn with the dog's face: the step it is on, no line while another dog works for it, asking when that dog needs the person", () => {
  const face = () => host.querySelector("[data-work-line] svg");
  receiveNativeRun(run());
  draw({ face: "working" });
  expect(face()?.getAttribute("data-mood")).toBe("run");
  expect(face()?.hasAttribute("data-paused")).toBe(false);
  draw({ bot: { ...bot, work: { kind: "waiting-on-dog", dogs: [{ id: "scout", name: "Scout" }] } } as Bot });
  expect(host.querySelector("[data-work-line]")).toBeNull();
  draw({ bot: { ...bot, work: { kind: "waiting-on-dog", dogs: [{ id: "scout", name: "Scout", ask: "Which repo?" }] } } as Bot });
  expect(face()?.getAttribute("data-mood")).toBe("ask");
});

it("says Thinking beside a drawn face that is thinking, in plain sight, with the age after it", () => {
  const face = () => host.querySelector("[data-work-line] svg");
  receiveNativeRun(run({ currentActivity: undefined }));
  draw({ face: "thinking" });
  const phrase = host.querySelector("[data-work-line-phrase]")!;
  expect(face()?.getAttribute("data-mood")).toBe("think");
  expect(phrase.textContent).toBe("Thinking");
  expect(phrase.className).not.toContain("sr-only");
  expect(phrase.className).toContain("thinking-shimmer");
  expect(host.querySelector("[data-work-line] .sr-only")).toBeNull();
  act(() => { vi.advanceTimersByTime(60_000); });
  draw({ face: "thinking" });
  expect(host.querySelector("[data-work-line-age]")?.textContent).toBe(" · for 1 min");
  expect(host.querySelector("[data-work-line]")?.textContent).toBe("Thinking · for 1 min");
});

it("says Working, with the turn's age, while the dog is busy with no step to name", () => {
  vi.setSystemTime(90_000);
  draw({ bot: { ...bot, turnStartedAt: 0 } as Bot });
  expect(host.querySelector("[data-work-line]")?.textContent).toBe("Working · for 1 min");
});

it("says the running helper's note while the dog is busy with no step of its own", () => {
  vi.setSystemTime(10_000);
  receiveNativeRun(run({ currentActivity: undefined, endedAt: 5_000, actors: [
    { id: "parent", kind: "parent", label: "Juniper", state: "waiting", startedAt: 0 },
    { id: "bg1", parentId: "parent", kind: "task", label: "Check", state: "running", startedAt: 0, background: true, note: { text: "Reading the deploy logs", at: 4_000 } },
  ] }));
  draw();
  expect(host.querySelector("[data-work-line]")?.textContent).toBe("Helper: Reading the deploy logs");
});

it("types its reply with its face and says so as soon as the home reports it writing back, and thinks again once the words have stood a moment", () => {
  const face = () => host.querySelector("[data-work-line] svg");
  receiveNativeRun(run({ currentActivity: undefined }));
  const replying: LiveStep = { id: "reply:jt:5", kind: "replying", startedAt: 5, lastActivityAt: 5 };
  draw({ face: "thinking", bot: { ...bot, step: replying } as unknown as Bot });
  expect(face()?.getAttribute("data-mood")).toBe("reply");
  expect(host.querySelector("[data-work-line-phrase]")?.textContent).toBe("Typing");
  expect(host.querySelector("[data-work-line-phrase]")?.className).not.toBe("sr-only");
  draw({ face: "thinking", bot: { ...bot, step: null } as unknown as Bot });
  expect(face()?.getAttribute("data-mood")).toBe("reply");
  act(() => { vi.advanceTimersByTime(STEADY_LINE.holdMs); });
  expect(face()?.getAttribute("data-mood")).toBe("think");
});

it("holds still through short pauses, says Working while the dog switches steps quickly, names a step that lasts, and names steps again once it has been calm", () => {
  const face = () => host.querySelector("[data-work-line] svg");
  const line = () => host.querySelector("[data-work-line]")?.textContent;
  const actors: NativeRun["actors"] = [
    { id: "parent", kind: "parent", label: "Juniper", state: "running", startedAt: 0 },
    { id: "bg1", parentId: "parent", kind: "subagent", label: "Check the rates", state: "running", startedAt: 0, background: true },
    { id: "bg2", parentId: "parent", kind: "subagent", label: "Check the terms", state: "running", startedAt: 0, background: true },
  ];
  let revision = 0;
  const step = (activity: NativeRun["currentActivity"]) => {
    receiveNativeRun(run({ revision: ++revision, actors, currentActivity: activity }));
    draw({ face: "working" });
  };
  const open = (id: string, kind: "search" | "tool", label: string): NativeRun["currentActivity"] => ({ id, actorId: "parent", kind, label, state: "running", startedAt: Date.now() });
  const fetch = (id: string) => open(id, "search", "WebFetch: https://example.com");
  step(fetch("f1"));
  expect(line()).toBe("Reading a web page · 2 side jobs");
  const moods = new Set<string | null | undefined>();
  for (const activity of [undefined, fetch("f2"), undefined, fetch("f3"), undefined, fetch("f4")]) {
    act(() => { vi.advanceTimersByTime(1_000); });
    step(activity);
    expect(line()).toBe("Reading a web page · 2 side jobs");
    moods.add(face()?.getAttribute("data-mood"));
  }
  expect(moods.size).toBe(1);
  for (const activity of [open("r1", "tool", "Read"), open("b1", "tool", "Bash"), open("e1", "tool", "Edit"), open("r2", "tool", "Read")]) {
    act(() => { vi.advanceTimersByTime(1_000); });
    step(activity);
  }
  act(() => { vi.advanceTimersByTime(STEADY_LINE.holdMs); });
  expect(line()).toBe("Working · 2 side jobs");
  const settled = face()?.getAttribute("data-mood");
  for (const activity of [open("b2", "tool", "Bash"), open("r3", "tool", "Read")]) {
    act(() => { vi.advanceTimersByTime(2_000); });
    step(activity);
    expect(line()).toBe("Working · 2 side jobs");
    expect(face()?.getAttribute("data-mood")).toBe(settled);
  }
  act(() => { vi.advanceTimersByTime(STEADY_LINE.longStepMs - 100); });
  expect(line()).toBe("Working · 2 side jobs");
  act(() => { vi.advanceTimersByTime(200); });
  expect(line()).toBe("Reading files · 2 side jobs");
  act(() => { vi.advanceTimersByTime(STEADY_LINE.calmMs); });
  step(undefined);
  act(() => { vi.advanceTimersByTime(STEADY_LINE.pauseMs - 100); });
  expect(line()).toBe("Reading files · 2 side jobs");
  act(() => { vi.advanceTimersByTime(200); });
  expect(line()).toBe("Thinking · for 1 min · 2 side jobs");
});

it("keeps the words beside a photo, which cannot act the thinking out", () => {
  receiveNativeRun(run({ currentActivity: undefined }));
  draw({ face: "thinking", bot: { ...bot, avatarUrl: "/api/attachments/juniper.png", avatarCrop: "circle" } as unknown as Bot });
  expect(host.querySelector("[data-work-line-phrase]")?.className).toContain("thinking-shimmer");
});

it("tries again with its own face, and dozes while it waits for usage", () => {
  const face = () => host.querySelector("[data-work-line] svg");
  draw({ face: "working", bot: { ...bot, work: { kind: "retrying" } } as Bot });
  expect(face()?.getAttribute("data-mood")).toBe("retry");
  draw({ face: "working", bot: { ...bot, work: { kind: "waiting-for-usage" } } as Bot });
  expect(face()?.getAttribute("data-mood")).toBe("sleep");
  draw({ face: "working", bot: { ...bot, work: { kind: "waiting-for-computer" } } as Bot });
  expect(face()?.getAttribute("data-mood")).toBe("wait");
});

it("starts a fresh ask at its own time, not at a run or step an earlier turn left open", () => {
  const later = 12 * 60 * 60_000;
  vi.setSystemTime(later);
  receiveNativeRun(run());
  const fresh: LiveStep = { id: "jt:fresh:thinking", kind: "thinking", startedAt: later, lastActivityAt: later };
  const sent = { ...bot, turnStartedAt: later, step: { id: "act-3", kind: "tool", startedAt: 0, lastActivityAt: 0 } } as unknown as Bot;
  draw({ bot: sent, fallback: fresh });
  const line = () => host.querySelector("[data-work-line]")?.textContent;
  expect(line()).toBe("Thinking");
  act(() => { vi.advanceTimersByTime(60_000); });
  expect(line()).toBe("Thinking · for 1 min");
  const current = run({ id: "run-2", turnId: "turn-2", startedAt: later + 1_000, currentActivity: { id: "act-9", actorId: "parent", kind: "tool", label: "Bash", state: "running", startedAt: later + 61_000 } });
  receiveNativeRun(current);
  draw({ bot: sent, fallback: fresh });
  expect(line()).toBe("Running a command");
});
