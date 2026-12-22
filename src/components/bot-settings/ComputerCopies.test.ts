// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, ApiError } from "@/state/store";
import { ComputerCopies, GOING_POLL_MS, copyMoment } from "./ComputerCopies";

vi.mock("@/state/store", () => {
  class ApiError extends Error {
    constructor(message: string, readonly status: number, readonly body?: Record<string, unknown>) { super(message); }
  }
  return { api: vi.fn(), ApiError };
});

const DAY = { kind: "day" as const, name: "2026-12-17", savedAt: "2026-12-17T20:47:56.921Z", bytes: 9 };
const BEFORE = { kind: "before" as const, name: "2026-12-19T18:09:29.005Z", savedAt: "2026-12-19T18:08:07.505Z", bytes: 9 };
const resting = (copies: unknown[] = [DAY], last: unknown = null) => ({ copies, going: null, last });

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.mocked(api).mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const show = () => act(async () => { root.render(createElement(ComputerCopies, { bot: { id: "dog-1", name: "Biscuit" } })); });
const settle = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });
const button = (within: Element, words: string) => [...within.querySelectorAll("button")].find((one) => one.textContent?.trim() === words);
const press = (target: Element | undefined) => act(async () => { target?.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
const when = (copy: typeof DAY | typeof BEFORE) => copyMoment(copy, [DAY, BEFORE]);

describe("the saved days of a dog's computer", () => {
  it("shows nothing for a dog with no saved copies, and nothing when they cannot be read", async () => {
    vi.mocked(api).mockResolvedValue(resting([]));
    await show();
    expect(host.innerHTML).toBe("");
    vi.mocked(api).mockRejectedValue(new Error("offline"));
    await show();
    expect(host.innerHTML).toBe("");
    expect(vi.mocked(api).mock.calls[0]![0]).toBe("/api/bots/dog-1/computer/copies");
  });

  it("lists each copy by the time it was saved, with one button each", async () => {
    vi.mocked(api).mockResolvedValue(resting([BEFORE, DAY]));
    await show();
    const rows = [...host.querySelectorAll("[data-computer-copy]")];
    expect(rows.map((row) => row.getAttribute("data-computer-copy"))).toEqual(["before:2026-12-19T18:09:29.005Z", "day:2026-12-17"]);
    expect(rows[0]!.textContent).toContain(`Before you went back, ${when(BEFORE)}`);
    expect(rows[1]!.textContent).toContain(when(DAY));
    expect(when(DAY)).toMatch(/December 17/);
    expect(rows.every((row) => button(row, "Go back"))).toBe(true);
    expect(host.querySelector("h3")?.textContent).toBe("Saved days");
  });

  it("asks before going back, sends the copy, shows the return while it runs and then its outcome", async () => {
    const went = { copy: DAY, at: 1, went: { went: true, copy: DAY, savedAt: DAY.savedAt } };
    vi.mocked(api)
      .mockResolvedValueOnce(resting())
      .mockResolvedValueOnce({ going: { copy: DAY, startedAt: 1 } })
      .mockResolvedValueOnce({ copies: [DAY], going: { copy: DAY, startedAt: 1 }, last: null })
      .mockResolvedValue(resting([BEFORE, DAY], went));
    await show();
    const row = host.querySelector("[data-computer-copy]")!;
    await press(button(row, "Go back"));
    expect(row.textContent).toContain("Biscuit's files and browser return to how they were then, and its open programs stop.");
    expect(vi.mocked(api)).toHaveBeenCalledTimes(1);
    await press(button(row, "Cancel"));
    expect(row.textContent).not.toContain("open programs stop");
    await press(button(row, "Go back"));
    await press(button(row, "Go back"));
    await settle();
    expect(vi.mocked(api).mock.calls[1]).toEqual(["/api/bots/dog-1/computer/go-back", { method: "POST", body: JSON.stringify({ copy: { kind: "day", name: "2026-12-17" } }) }]);
    expect(host.querySelector("[data-computer-copies]")?.getAttribute("data-computer-copies")).toBe("going");
    expect(host.querySelector('[role="status"]')?.textContent).toBe(`Going back to ${when(DAY)}. This takes a few minutes.`);
    expect(button(host, "Go back")?.disabled).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(GOING_POLL_MS); });
    expect(host.querySelector("[data-computer-copies]")?.getAttribute("data-computer-copies")).toBe("resting");
    expect(host.querySelector('[role="status"]')?.textContent).toBe(`Biscuit's computer is back to ${when(DAY)}.`);
    expect(host.querySelectorAll("[data-computer-copy]")).toHaveLength(2);
    const calls = vi.mocked(api).mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(GOING_POLL_MS * 3); });
    expect(vi.mocked(api).mock.calls.length).toBe(calls);
  });

  it("says why when the dog is working or the return was refused", async () => {
    vi.mocked(api).mockResolvedValueOnce(resting()).mockRejectedValueOnce(new ApiError("working", 409, { code: "working" }));
    await show();
    const row = host.querySelector("[data-computer-copy]")!;
    await press(button(row, "Go back"));
    await press(button(row, "Go back"));
    await settle();
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Biscuit is working. Stop it or wait for it to finish, then go back.");
    act(() => root.unmount());
    root = createRoot(host);
    vi.mocked(api).mockReset().mockResolvedValue(resting([DAY], { copy: DAY, at: 1, went: { went: false, why: "changed" } }));
    await show();
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("Biscuit's files changed while they were being saved, so nothing was changed. Try again.");
  });

  const unsure = "later.dog could not tell whether Biscuit's computer went back. Check the computer in a few minutes before you try again.";
  const alert = () => host.querySelector('[role="alert"]')?.textContent;
  const pressGoBack = async () => {
    const row = host.querySelector("[data-computer-copy]")!;
    await press(button(row, "Go back"));
    await press(button(row, "Go back"));
    await settle();
  };

  it.each([
    ["no answer came back", { why: "outcome unknown" }, unsure],
    ["the service could not tell", { why: "unknown" }, unsure],
    ["the service could not tell after stopping programs", { why: "unknown", stopped: true }, "later.dog could not tell whether Biscuit's computer went back. Its open programs were stopped. Check the computer in a few minutes before you try again."],
    ["it did not go back but had closed programs", { why: "could not save", stopped: true }, "Biscuit's computer could not go back, and any programs it had open were closed. Try again in a minute."],
    ["setting the copy failed, which may have touched recent files", { why: "could not set the copy" }, "Biscuit's computer could not go back. Check its recent files before you try again."],
    ["setting the copy failed after programs were closed", { why: "could not set the copy", stopped: true }, "Biscuit's computer could not go back, and any programs it had open were closed. Check its recent files before you try again."],
    ["nothing was sent", { why: "box not answering" }, "Biscuit's computer could not go back, and nothing was changed. Try again in a minute."],
  ])("words a return where %s", async (_name, went, words) => {
    vi.mocked(api).mockResolvedValue(resting([DAY], { copy: DAY, at: 1, went: { went: false, ...went } }));
    await show();
    expect(alert()).toBe(words);
  });

  it.each([
    ["the request got no answer", new TypeError("Failed to fetch")],
    ["something between gave up on the request", new ApiError("bad gateway", 502)],
  ])("does not say nothing changed when %s", async (_name, error) => {
    vi.mocked(api).mockResolvedValueOnce(resting()).mockRejectedValueOnce(error).mockResolvedValue(resting());
    await show();
    await pressGoBack();
    expect(alert()).toBe(unsure);
    expect(vi.mocked(api)).toHaveBeenCalledTimes(3);
    expect(host.textContent).not.toContain("open programs stop");
  });

  it.each([
    ["a lost answer", new TypeError("Failed to fetch")],
    ["a return already running", new ApiError("going", 409, { code: "going" })],
  ])("shows the return that is running after %s, with no refusal beside it", async (_name, error) => {
    vi.mocked(api).mockResolvedValueOnce(resting()).mockRejectedValueOnce(error).mockResolvedValue({ copies: [DAY], going: { copy: DAY, startedAt: 1 }, last: null });
    await show();
    await pressGoBack();
    expect(host.querySelector("[data-computer-copies]")?.getAttribute("data-computer-copies")).toBe("going");
    expect(alert()).toBeUndefined();
    expect(host.querySelector('[role="status"]')?.textContent).toBe(`Going back to ${when(DAY)}. This takes a few minutes.`);
  });

  it("says a return is already running when the press was turned away for it and the list cannot be read", async () => {
    vi.mocked(api).mockResolvedValueOnce(resting()).mockRejectedValueOnce(new ApiError("going", 409, { code: "going" })).mockRejectedValue(new ApiError("unread", 502));
    await show();
    await pressGoBack();
    expect(alert()).toBe("Biscuit's computer is already going back. Check it again in a few minutes.");
  });

  it("shows the return it started when the list cannot be read afterwards, and reads it again until it can", async () => {
    vi.mocked(api)
      .mockResolvedValueOnce(resting())
      .mockResolvedValueOnce({ going: { copy: DAY, startedAt: 1 } })
      .mockRejectedValueOnce(new ApiError("unread", 502))
      .mockResolvedValue(resting([DAY], { copy: DAY, at: 1, went: { went: true, copy: DAY, savedAt: DAY.savedAt } }));
    await show();
    await pressGoBack();
    expect(host.querySelector('[role="status"]')?.textContent).toBe(`Going back to ${when(DAY)}. This takes a few minutes.`);
    expect(button(host, "Go back")?.disabled).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(GOING_POLL_MS); });
    expect(host.querySelector('[role="status"]')?.textContent).toBe(`Biscuit's computer is back to ${when(DAY)}.`);
  });
});
