// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COLLAPSE_MS } from "@/lib/collapse-phase";
import { forgetLinkPreviews, KEPT_FOUND_MS, KEPT_MISSED_MS, KEPT_PREVIEWS_KEY, LINK_PREVIEW_WAIT_MS } from "@/lib/link-previews";

type Answer = { resolve: (value: unknown) => void; reject: (error: unknown) => void };

const network = vi.hoisted(() => ({ waiting: new Map<string, Answer>(), asked: [] as Array<{ url: string; init: unknown }> }));

vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return {
    ...original,
    api: (path: string, init?: unknown) => new Promise((resolve, reject) => {
      const url = decodeURIComponent(new URL(path, "https://home.example").searchParams.get("url") ?? "");
      network.asked.push({ url, init });
      network.waiting.set(url, { resolve, reject });
    }),
  };
});

const { LinkPreviews } = await import("./LinkPreviewCard");

let host: HTMLDivElement;
let root: Root;

async function show(text: string) {
  await act(async () => root.render(createElement(LinkPreviews, { text })));
}

async function answer(url: string, preview: unknown) {
  await act(async () => network.waiting.get(url)!.resolve({ preview }));
}

const slot = (url: string) => host.querySelector<HTMLElement>(`[data-link-preview="${url}"]`);
const fold = (url: string) => slot(url)?.closest<HTMLElement>(".collapsible") ?? null;

beforeEach(() => {
  localStorage.clear();
  forgetLinkPreviews();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("a link preview holds its place", () => {
  it("holds a slot of the filled card's height and width, named by the link's host, while the home looks the page up", async () => {
    const url = "https://www.tartine.com/menu";
    await show(`Lunch is at ${url} today.`);
    const card = slot(url)!;
    expect(card.dataset.previewSlot).toBe("loading");
    expect(card.className.split(" ")).toEqual(expect.arrayContaining(["h-[76px]", "w-[460px]", "max-w-full"]));
    expect(card.textContent).toContain("tartine.com");
    expect(fold(url)!.dataset.open).toBe("true");
    expect(network.asked.at(-1)).toEqual({ url, init: { timeoutMs: LINK_PREVIEW_WAIT_MS } });
  });

  it("fills the same slot in place when the preview answers", async () => {
    const url = "https://bluebottlecoffee.com/cafes";
    await show(`Try ${url}`);
    const held = slot(url)!;
    const heldClass = held.className;
    await answer(url, { url, title: "Blue Bottle cafes", description: "Coffee in Oakland", site: "Blue Bottle", image: "https://bluebottlecoffee.com/cup.jpg" });
    const filled = slot(url)!;
    expect(filled).toBe(held);
    expect(filled.className).toBe(heldClass);
    expect(filled.dataset.previewSlot).toBe("found");
    expect(filled.textContent).toContain("Blue Bottle cafes");
    expect(filled.textContent).toContain("Coffee in Oakland");
    expect(filled.querySelector(".link-preview-fill")!.getAttribute("data-filled")).toBe("true");
    expect(filled.querySelector("img")!.getAttribute("data-filled")).toBe("false");
  });

  it("folds the slot closed with the app's fold when there is no preview", async () => {
    vi.useFakeTimers();
    const url = "https://plain.example/notes";
    await show(`See ${url}`);
    await answer(url, null);
    expect(fold(url)!.dataset.open).toBe("false");
    await act(async () => { vi.advanceTimersByTime(COLLAPSE_MS + 20); });
    expect(slot(url)).toBeNull();
    expect(host.querySelector(".collapsible")).toBeNull();
  });

  it("draws an answer it already has from the first frame: a preview filled, a miss not at all", async () => {
    vi.useFakeTimers();
    const found = "https://known.example/found";
    const missed = "https://known.example/missed";
    await show(`First: ${found} and ${missed}`);
    await answer(found, { url: found, title: "Known page" });
    await answer(missed, null);
    await act(async () => { vi.advanceTimersByTime(COLLAPSE_MS + 20); });
    await act(async () => root.render(createElement("div")));
    const asks = network.asked.length;
    await show(`Again: ${found} and ${missed}`);
    expect(network.asked.length).toBe(asks);
    expect(slot(found)!.dataset.previewSlot).toBe("found");
    expect(slot(found)!.querySelector(".link-preview-fill")!.getAttribute("data-filled")).toBe("true");
    expect(slot(missed)).toBeNull();
  });

  it("folds when the ask fails or runs out of time, and asks again the next time the reply is drawn", async () => {
    vi.useFakeTimers();
    const url = "https://slow.example/page";
    await show(`Look at ${url}`);
    await act(async () => network.waiting.get(url)!.reject(new DOMException("timed out", "TimeoutError")));
    expect(fold(url)!.dataset.open).toBe("false");
    await act(async () => { vi.advanceTimersByTime(COLLAPSE_MS + 20); });
    await act(async () => root.render(createElement("div")));
    const asks = network.asked.length;
    await show(`Look at ${url}`);
    expect(network.asked.length).toBe(asks + 1);
    expect(slot(url)!.dataset.previewSlot).toBe("loading");
  });
});

describe("what a link preview learned lasts past a restart", () => {
  async function learn(found: string, missed: string) {
    await show(`${found} and ${missed}`);
    await answer(found, { url: found, title: "Kept page", site: "Kept" });
    await answer(missed, null);
    await act(async () => { vi.advanceTimersByTime(COLLAPSE_MS + 20); });
    await act(async () => root.render(createElement("div")));
  }

  it("draws a reply final from its first frame after a restart, without asking again", async () => {
    vi.useFakeTimers();
    const found = "https://kept.example/found";
    const missed = "https://kept.example/missed";
    await learn(found, missed);
    forgetLinkPreviews();
    const asks = network.asked.length;
    await show(`Again: ${found} and ${missed}`);
    expect(network.asked.length).toBe(asks);
    expect(slot(found)!.dataset.previewSlot).toBe("found");
    expect(slot(found)!.textContent).toContain("Kept page");
    expect(slot(missed)).toBeNull();
  });

  it("asks again once an answer is old: a miss after a day, a preview after a week", async () => {
    vi.useFakeTimers();
    const found = "https://aging.example/found";
    const missed = "https://aging.example/missed";
    await learn(found, missed);
    vi.setSystemTime(Date.now() + KEPT_MISSED_MS + 1_000);
    forgetLinkPreviews();
    await show(`${found} and ${missed}`);
    expect(slot(found)!.dataset.previewSlot).toBe("found");
    expect(slot(missed)!.dataset.previewSlot).toBe("loading");
    await act(async () => root.render(createElement("div")));
    vi.setSystemTime(Date.now() + KEPT_FOUND_MS);
    forgetLinkPreviews();
    await show(`${found} and ${missed}`);
    expect(slot(found)!.dataset.previewSlot).toBe("loading");
  });

  it("starts over from a kept list it cannot read", async () => {
    localStorage.setItem(KEPT_PREVIEWS_KEY, "{not json");
    forgetLinkPreviews();
    const url = "https://unread.example/page";
    await show(`See ${url}`);
    expect(slot(url)!.dataset.previewSlot).toBe("loading");
  });
});
