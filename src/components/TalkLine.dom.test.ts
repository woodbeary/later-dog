// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BotEditorStore, initialState, type Bot, type Message } from "@/state/store";
import { ACORN, askedOf, BIRCH, CEDAR, DUNE, heardFrom, talkOf } from "@/lib/talk-fixture";
import { ExchangeThreadContext } from "./QuietLines";
import { TalkLine } from "./TalkLine";

let host: HTMLDivElement;
let root: Root;
const bots = [
  { id: ACORN.id, name: "Acorn renamed", color: "green", threadId: "a" },
  { id: BIRCH.id, name: BIRCH.name, color: "blue", threadId: "b" },
] as Bot[];

async function draw(messages: Message[], { forceOpen = false, working = false } = {}) {
  const item = talkOf(messages);
  await act(async () => root.render(createElement(BotEditorStore, {
    value: { state: { ...initialState, bots }, dispatch: vi.fn(),
      flushBotPatches: vi.fn(async () => null), refreshInstances: vi.fn(async () => {}), refreshModels: vi.fn(async () => {}),
    },
    children: createElement(ExchangeThreadContext.Provider, { value: { thread: messages, working } },
      createElement(TalkLine, { item, forceOpen, renderPart: (part) => createElement("p", { key: part.id, "data-shown-part": part.kind }) })),
  })));
}
const line = () => host.querySelector<HTMLButtonElement>('[data-quiet-line="talk"] button');
const parts = () => [...host.querySelectorAll("[data-shown-part]")].map((part) => part.getAttribute("data-shown-part"));

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const DONE = [heardFrom(ACORN, 1), askedOf(BIRCH, 2, "completed"), heardFrom(CEDAR, 3), heardFrom(DUNE, 4)];

it("draws a finished run as one closed line that counts the messages and names the dogs as they are called now", async () => {
  await draw(DONE);
  expect(line()?.getAttribute("aria-expanded")).toBe("false");
  expect(host.querySelector("[data-talk-count]")?.textContent).toBe("4 messages with");
  expect(host.querySelector("[data-talk-names]")?.textContent).toBe("Acorn renamed, Birch +2");
  expect(parts()).toEqual([]);
});

it("opens into the same lines and blocks as before on a click, and closes again", async () => {
  await draw(DONE);
  await act(async () => line()!.click());
  expect(line()?.getAttribute("aria-expanded")).toBe("true");
  expect(parts()).toEqual(["exchange", "team", "exchange", "exchange"]);
  expect(line()?.getAttribute("aria-controls")).toBe(host.querySelector("[data-talk-parts]")?.id);
  await act(async () => line()!.click());
  expect(parts()).toEqual([]);
});

it("is open when the chat was asked to show a message inside it", async () => {
  await draw(DONE, { forceOpen: true });
  expect(line()?.getAttribute("aria-expanded")).toBe("true");
  expect(parts()).toHaveLength(4);
});

it("stays as the lines and blocks themselves, with no line over them, while a dog near its start is still working", async () => {
  await draw([heardFrom(ACORN, 1), askedOf(BIRCH, 2, "running"), heardFrom(CEDAR, 3)], { working: true });
  expect(line()).toBeNull();
  expect(parts()).toEqual(["exchange", "team", "exchange"]);
});

it("keeps what is finished as one line and shows the ask that is still open, and all after it, beneath", async () => {
  await draw([...DONE, askedOf(ACORN, 5, "needs-you"), heardFrom(CEDAR, 6)], { working: true });
  expect(host.querySelector("[data-talk-count]")?.textContent).toBe("4 messages with");
  expect(line()?.getAttribute("aria-expanded")).toBe("false");
  expect(parts()).toEqual(["team", "exchange"]);
});
