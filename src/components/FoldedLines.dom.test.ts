// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLocale } from "@/lib/i18n";
import type { Message } from "@/state/store";
import { AnswerLine, FyiLine } from "./QuietLines";
import { foldsAway } from "../../shared/folded-answer";

vi.mock("@/state/store-selectors", () => ({
  useDogsApartFromMessages: () => [],
  useRoomsApartFromMessages: () => [],
  useStoreDispatch: () => () => {},
}));
vi.mock("./Avatar", () => ({ BotAvatar: () => null }));

let host: HTMLDivElement;
let root: Root;
const message = {
  id: "m1", at: 1, role: "bot", kind: "activity",
  from: { botId: "b1", name: "Biz", color: "yellow" },
  fyi: { text: "The store room is locked until Friday." },
} as unknown as Message;

beforeEach(() => {
  setLocale("en");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

describe("a note from another dog", () => {
  it("is one line until it is opened", async () => {
    await act(async () => { root.render(createElement(FyiLine, { message })); });
    const button = host.querySelector("button")!;
    expect(button.getAttribute("aria-expanded")).toBe("false");
    expect(host.textContent).toContain("Biz");
    expect(host.textContent).not.toContain("locked until Friday");
    await act(async () => { button.click(); });
    expect(button.getAttribute("aria-expanded")).toBe("true");
    expect(host.textContent).toContain("locked until Friday");
  });
});

describe("an answer to another dog", () => {
  const answer = { id: "m2", at: 2, role: "bot", kind: "text", text: "@Biz there are 42 chairs.", answeringDogs: ["Biz"] } as unknown as Message;

  it("is one line until it is opened", async () => {
    await act(async () => { root.render(createElement(AnswerLine, { message: answer, children: createElement("p", null, answer.text) })); });
    const button = host.querySelector("button")!;
    expect(host.textContent).toContain("Replied to Biz");
    expect(host.textContent).not.toContain("42 chairs");
    await act(async () => { button.click(); });
    expect(host.textContent).toContain("42 chairs");
  });

  it("is open when a search or a jump lands on it", async () => {
    await act(async () => { root.render(createElement(AnswerLine, { message: answer, forceOpen: true, children: createElement("p", null, answer.text) })); });
    expect(host.querySelector("button")!.getAttribute("aria-expanded")).toBe("true");
    expect(host.textContent).toContain("42 chairs");
  });

  it("stays open in full when something came with it", () => {
    expect(foldsAway(answer)).toBe(true);
    expect(foldsAway({ ...answer, attachments: [{ kind: "file", path: "/a/report.pdf", mime: "application/pdf", name: "report.pdf" }] })).toBe(false);
    expect(foldsAway({ ...answer, results: {} as NonNullable<Message["results"]> })).toBe(false);
    expect(foldsAway({ ...answer, answeringDogs: undefined })).toBe(false);
    expect(foldsAway({ ...answer, role: "user" })).toBe(false);
  });
});
