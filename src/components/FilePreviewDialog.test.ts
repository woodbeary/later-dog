// @vitest-environment happy-dom
import { act, createElement, Fragment } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock("@/lib/message-file", () => ({ requestMessageFile: fixture.request }));

const { FilePreviewDialog } = await import("./FilePreviewDialog");
const { AttachedFileChip } = await import("./AttachmentPreview");
const { FilePreviewHost } = await import("./FilePreviewHost");

let root: Root;
let host: HTMLDivElement;
const message = { threadId: "t1", messageId: "m1" };

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  HTMLDialogElement.prototype.showModal ??= function showModal(this: HTMLDialogElement) { this.setAttribute("open", ""); };
  HTMLDialogElement.prototype.close ??= function close(this: HTMLDialogElement) { this.removeAttribute("open"); };
  URL.createObjectURL ??= () => "blob:preview";
  URL.revokeObjectURL ??= () => {};
  const happy = (window as { happyDOM?: { settings?: { disableIframePageLoading?: boolean } } }).happyDOM;
  if (happy?.settings) happy.settings.disableIframePageLoading = true;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  fixture.request.mockReset();
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  delete (window as { laterdog?: unknown }).laterdog;
});

const settle = () => act(async () => {
  for (let round = 0; round < 8; round += 1) await Promise.resolve();
  await new Promise((done) => setTimeout(done, 0));
});
const dialog = () => document.querySelector<HTMLDialogElement>("[data-file-preview-dialog]");
const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent?.trim() === label || item.getAttribute("aria-label") === label);
const open = (name: string, path = `/work/${name}`) => act(() => root.render(createElement(FilePreviewDialog, { path, name, message, returnFocus: null, onClose: () => {} })));

describe("previewing a file in the app", () => {
  it("renders a Markdown file, and shows its source on request", async () => {
    fixture.request.mockResolvedValue(new Response("# Launch plan\n\nShip on **Friday**."));
    open("plan.md");
    await settle();
    expect(fixture.request).toHaveBeenCalledWith("/work/plan.md", message, expect.any(AbortSignal), { list: true });
    expect(dialog()?.hasAttribute("open")).toBe(true);
    expect(dialog()?.querySelector("h1")?.textContent).toBe("Launch plan");
    expect(dialog()?.querySelector("strong")?.textContent).toBe("Friday");
    expect(dialog()?.textContent).toContain("MD · 34 B");
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Close preview");
    act(() => button("Source")!.click());
    await settle();
    expect(dialog()?.querySelector("h1")).toBeNull();
    expect(dialog()?.textContent).toContain("# Launch plan");
  });

  it("shows a PDF in the app's own viewer", async () => {
    fixture.request.mockResolvedValue(new Response(new Uint8Array([37, 80, 68, 70])));
    open("paper.pdf");
    await settle();
    const frame = dialog()?.querySelector("iframe");
    expect(frame?.getAttribute("src")).toMatch(/^blob:/);
    expect(frame?.getAttribute("title")).toBe("paper.pdf");
  });

  it("shows a web page with scripts off", async () => {
    fixture.request.mockResolvedValue(new Response("<h1>Report</h1><script>parent.alert(1)</script>"));
    open("report.html");
    await settle();
    const frame = dialog()?.querySelector("iframe");
    expect(frame?.getAttribute("sandbox")).toBe("");
    expect(frame?.getAttribute("srcdoc")).toContain("Content-Security-Policy");
  });

  it("opens a folder's files one by one", async () => {
    const listing = { name: "out", entries: [{ name: "notes.txt", bytes: 5, mime: "text/plain" }], truncated: false };
    fixture.request.mockImplementation(async (_path: string, _message: unknown, _signal: AbortSignal, folder: { entry?: string }) => folder.entry
      ? new Response("hello")
      : new Response(JSON.stringify(listing), { headers: { "x-laterdog-folder": "1" } }));
    open("out");
    await settle();
    expect(dialog()?.textContent).toContain("Folder");
    act(() => button("notes.txt5 B")!.click());
    await settle();
    expect(fixture.request).toHaveBeenLastCalledWith("/work/out", message, expect.any(AbortSignal), { entry: "notes.txt" });
    expect(dialog()?.querySelector("h2")?.textContent).toBe("notes.txt");
    expect(dialog()?.textContent).toContain("hello");
    act(() => button("Back to out")!.click());
    await settle();
    expect(dialog()?.querySelector("h2")?.textContent).toBe("out");
  });

  it("offers a copy when there is nothing to show", async () => {
    fixture.request.mockResolvedValue(new Response(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x00])));
    open("bundle.zip");
    await settle();
    expect(dialog()?.textContent).toContain("There's no preview for this kind of file.");
    expect(button("Save a copy of bundle.zip")).toBeTruthy();
  });

  it("closes when the person presses outside it, and stays open for a press inside", async () => {
    fixture.request.mockResolvedValue(new Response("some notes"));
    const onClose = vi.fn();
    act(() => root.render(createElement(FilePreviewDialog, { path: "/work/notes.txt", name: "notes.txt", message, returnFocus: null, onClose })));
    await settle();
    const inside = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    act(() => { dialog()!.querySelector("h2")!.dispatchEvent(inside); });
    expect(onClose).not.toHaveBeenCalled();
    expect(inside.defaultPrevented).toBe(false);
    const outside = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    act(() => { dialog()!.dispatchEvent(outside); });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(outside.defaultPrevented).toBe(true);
  });

  it("says when the file can't be fetched, and tries again", async () => {
    fixture.request.mockRejectedValueOnce(new Error("That file could not be downloaded"));
    fixture.request.mockResolvedValueOnce(new Response("back again"));
    open("notes.txt");
    await settle();
    expect(dialog()?.textContent).toContain("That file could not be downloaded");
    act(() => button("Retry")!.click());
    await settle();
    expect(dialog()?.textContent).toContain("back again");
  });
});

describe("clicking a file in the chat", () => {
  const file = { name: "plan.md", path: "/work/plan.md", private: true };

  it("opens the preview instead of downloading", async () => {
    fixture.request.mockResolvedValue(new Response("# Plan"));
    act(() => root.render(createElement(Fragment, null, createElement(AttachedFileChip, { file, message }), createElement(FilePreviewHost))));
    const chip = host.querySelector<HTMLButtonElement>("[data-file-preview]")!;
    act(() => chip.click());
    await settle();
    await settle();
    expect(dialog()?.querySelector("h1")?.textContent).toBe("Plan");
    expect(fixture.request).toHaveBeenCalledTimes(1);
    act(() => button("Close preview")!.click());
    await settle();
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(chip);
  });

  it("hands a document only the Mac can show straight to Quick Look", async () => {
    const previewFile = vi.fn(async () => true);
    (window as { laterdog?: unknown }).laterdog = { previewFile };
    fixture.request.mockResolvedValue(new Response(new Uint8Array([80, 75, 3, 4])));
    act(() => root.render(createElement(Fragment, null, createElement(AttachedFileChip, { file: { name: "deck.key", path: "/work/deck.key", private: true }, message }), createElement(FilePreviewHost))));
    act(() => host.querySelector<HTMLButtonElement>("[data-file-preview]")!.click());
    await settle();
    expect(previewFile).toHaveBeenCalledWith("deck.key", new Uint8Array([80, 75, 3, 4]));
    expect(dialog()).toBeNull();
  });

  it("still saves a copy from its own button", async () => {
    act(() => root.render(createElement(AttachedFileChip, { file, message })));
    expect(host.querySelector('[aria-label="Save a copy of plan.md"]')).toBeTruthy();
    expect(host.querySelector('[aria-label="Preview plan.md"]')).toBeTruthy();
  });
});
