// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DogRowFacts } from "@/lib/dog-row";
import { STEADY_LINE } from "@/lib/steady-line";
import { useSteadyFacts } from "./use-steady";

let root: Root;
let host: HTMLDivElement;
let seen: DogRowFacts | null = null;

function Probe({ facts }: { facts: DogRowFacts }) {
  seen = useSteadyFacts(facts);
  return null;
}

const facts = (step: string | null, doing: DogRowFacts["doing"], working = true): DogRowFacts => ({
  waiting: false, working, teammates: false, queued: false, unread: false, work: null, step, doing, helperAsk: null, dot: working ? "working" : null,
});

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ now: 0 });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.useRealTimers(); vi.unstubAllGlobals(); });

const draw = (next: DogRowFacts) => act(() => root.render(createElement(Probe, { facts: next })));

it("keeps a sidebar row on Working while its dog switches steps quickly, and lets a dog that stopped show at once", () => {
  draw(facts("Searching the web", "web"));
  for (const [index, next] of [facts("Thinking", "thinking"), facts("Reading a web page", "page"), facts("Thinking", "thinking")].entries()) {
    act(() => { vi.advanceTimersByTime(1_000); });
    draw(next);
    expect(seen?.step).toBe(["Searching the web", "Searching the web", "Reading a web page"][index]);
  }
  act(() => { vi.advanceTimersByTime(STEADY_LINE.holdMs); });
  expect(seen).toMatchObject({ step: "Working", doing: null });
  draw(facts(null, null, false));
  expect(seen).toMatchObject({ working: false, step: null, doing: null });
});
