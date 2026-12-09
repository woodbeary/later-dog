// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COLLAPSE_MS } from "@/lib/collapse-phase";
import { forgetLinkPreviews, LINK_PREVIEW_WAIT_MS, type LinkPreviewAnswers } from "@/lib/link-previews";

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

async function show(text: string, answers?: LinkPreviewAnswers) {
  await act(async () => root.render(createElement(LinkPreviews, { text, answers })));
}

async function answer(url: string, preview: unknown) {
  await act(async () => network.waiting.get(url)!.resolve({ preview }));
}

const slot = (url: string) => host.querySelector<HTMLElement>(`[data-link-preview="${url}"]`);
const fold = (url: string) => slot(url)?.closest<HTMLElement>(".collapsible") ?? null;

beforeEach(() => {
  localStorage.clear();
  forgetLinkPreviews();
  network.asked.length = 0;
  network.waiting.clear();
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

describe("the home's answer rides on the reply", () => {
  it("draws the home's answer from the first frame without asking: a preview filled in place, a miss not at all", async () => {
    const found = "https://told.example/found";
    const missed = "https://told.example/missed";
    await show(`Both: ${found} and ${missed}`, { [found]: { url: found, title: "Told page", site: "Told" }, [missed]: null });
    expect(network.asked).toEqual([]);
    expect(slot(found)!.dataset.previewSlot).toBe("found");
    expect(slot(found)!.textContent).toContain("Told page");
    expect(slot(found)!.querySelector(".link-preview-fill")!.getAttribute("data-filled")).toBe("true");
    expect(slot(missed)).toBeNull();
    expect(host.querySelectorAll(".collapsible")).toHaveLength(1);
  });

  it("asks the home only for the links the reply carries no answer for", async () => {
    const told = "https://told.example/page";
    const untold = "https://untold.example/page";
    await show(`${told} and ${untold}`, { [told]: { url: told, title: "Told page" } });
    expect(network.asked.map((ask) => ask.url)).toEqual([untold]);
    expect(slot(untold)!.dataset.previewSlot).toBe("loading");
  });

  it("takes the answer the home sends with the reply while the slot waits, in the same slot", async () => {
    vi.useFakeTimers();
    const found = "https://late.example/found";
    const missed = "https://late.example/missed";
    await show(`${found} and ${missed}`);
    const held = slot(found)!;
    await show(`${found} and ${missed}`, { [found]: { url: found, title: "Late page" }, [missed]: null });
    expect(slot(found)).toBe(held);
    expect(held.dataset.previewSlot).toBe("found");
    expect(held.textContent).toContain("Late page");
    expect(fold(missed)!.dataset.open).toBe("false");
    await act(async () => { vi.advanceTimersByTime(COLLAPSE_MS + 20); });
    expect(slot(missed)).toBeNull();
  });

  it("keeps nothing on the device: after a restart it asks the home again unless the reply carries the answer", async () => {
    const url = "https://restart.example/page";
    await show(`See ${url}`);
    await answer(url, { url, title: "Restart page" });
    expect(localStorage.length).toBe(0);
    await act(async () => root.render(createElement("div")));
    forgetLinkPreviews();
    const asks = network.asked.length;
    await show(`See ${url}`);
    expect(network.asked.length).toBe(asks + 1);
    expect(slot(url)!.dataset.previewSlot).toBe("loading");
    await act(async () => root.render(createElement("div")));
    await show(`See ${url}`, { [url]: { url, title: "Restart page" } });
    expect(slot(url)!.dataset.previewSlot).toBe("found");
  });
});
