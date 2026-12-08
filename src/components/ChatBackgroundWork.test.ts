// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatBackground } from "./ChatBackgroundWork";
import type { BackgroundRow } from "@/lib/background-work";

vi.mock("@/state/store", () => ({ api: vi.fn() }));

const { ChatBackgroundWork } = await import("./ChatBackgroundWork");

const MINUTE = 60_000;
const NOW = 1_800_000_000_000;

let host: HTMLDivElement;
let root: Root;

const background = (rows: BackgroundRow[], now = NOW): ChatBackground => ({ rows, now, going: rows.length, open: () => {}, stop: async () => {} });
const render = async (value: ChatBackground) => {
  await act(async () => root.render(createElement(ChatBackgroundWork, { background: value, divided: false })));
  return [...host.querySelectorAll("[data-background-row]")].map((row) => row.textContent);
};

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("a helper's line in the chat's background work", () => {
  const helper: BackgroundRow = { id: "helper:run:a", kind: "helper", title: "Look up rates", status: "running", at: NOW - 30 * MINUTE, note: { text: "146 of 300 checked", at: NOW - 2 * MINUTE } };

  it("shows its latest progress note and how long ago it came, in one quiet line", async () => {
    const [line] = await render(background([helper]));
    expect(line).toContain("Look up rates");
    expect(line).toContain("146 of 300 checked · 2 min ago");
    expect(host.querySelectorAll("[data-background-note]")).toHaveLength(1);
    expect(host.querySelectorAll("[data-background-row]")).toHaveLength(1);
  });

  it("keeps the age current from the panel's one clock", async () => {
    expect((await render(background([helper], NOW + 5 * MINUTE)))[0]).toContain("146 of 300 checked · 7 min ago");
  });

  it("says plainly that it is running when it has not written a note yet, and drops the note once finished", async () => {
    const quiet = { ...helper, note: undefined };
    const finished: BackgroundRow = { ...helper, id: "helper:run:b", status: "finished" };
    const [first, second] = await render(background([quiet, finished]));
    expect(first).toContain("Helper · Running");
    expect(second).not.toContain("146 of 300");
    expect(host.querySelectorAll("[data-background-note]")).toHaveLength(0);
  });
});
