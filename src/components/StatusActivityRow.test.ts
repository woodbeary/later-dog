// @vitest-environment happy-dom
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { InstanceInfo, Message } from "@/state/store";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { StatusActivityRow } from "./StatusActivityRow";
import { groupTranscript } from "@/lib/activity-runs";

const fixture = vi.hoisted(() => {
  const rest = { since: "2026-10-13T11:00:00Z", until: "2026-10-13T13:00:00Z", estimated: true };
  return {
    rest,
    resting: { a: rest } as Record<string, unknown>,
    modelResting: {} as Record<string, unknown>,
    api: vi.fn(async (_path: string, _init?: { method?: string }) => ({ ok: true })),
  };
});
vi.mock("@/state/store", () => ({
  api: fixture.api,
  useStore: () => ({ state: { config: { accountBattery: { resting: fixture.resting, modelResting: fixture.modelResting } }, instances: [
    { instanceId: "b", displayName: "Work", driverKind: "codex", snapshot: { state: "available", authenticated: true }, models: { default: "gpt", options: [] } } satisfies InstanceInfo,
  ] } }),
}));
const render = (prefix: string, carry = true, model?: string) => {
  const host = document.createElement("div");
  const message: Message = { id: "notice", at: Date.now(), role: "bot", kind: "activity", tool: {
    name: `${prefix}: Running on Work`, ok: true, ...(carry ? { carry: { from: "a", to: "b" } } : {}),
  } };
  host.innerHTML = renderToStaticMarkup(createElement(StatusActivityRow, { message, ...(model ? { model } : {}) }));
  return host;
};
afterEach(() => vi.useRealTimers());

describe("account carry notices", () => {
  it.each(["notice", "recovery"])("shows the actual account handoff for %s arrivals", (prefix) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-13T12:00:00Z"));
    const host = render(prefix);
    expect(host.querySelector("[data-account-carry]")).not.toBeNull();
    expect(host.querySelector("[data-sleeping-dog]")).not.toBeNull();
    expect(host.querySelector('[data-recharge="unknown"]')).not.toBeNull();
    expect(host.querySelector("[aria-valuenow]")).toBeNull();
    expect(host.textContent).toBe("Running on Work");
  });
  it("shows the account it left resting for the model the chat runs on, and not for another model", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-13T12:00:00Z"));
    fixture.resting = {};
    fixture.modelResting = { a: [{ model: "Fable", label: "Fable weekly limit", since: "2026-10-13T11:00:00Z", until: "2026-10-13T13:00:00Z" }] };
    try {
      const fable = render("notice", true, "claude-fable-5-1");
      expect(fable.querySelector("[data-sleeping-dog]")).not.toBeNull();
      expect(fable.querySelector('[data-recharge="50"]')).not.toBeNull();
      expect(render("notice", true, "claude-opus-5-5").querySelector("[data-sleeping-dog]")).toBeNull();
    } finally {
      fixture.resting = { a: fixture.rest };
      fixture.modelResting = {};
    }
  });

  it("marks the account it left as needing a sign-in, not as resting, when its sign-in stopped working", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-13T12:00:00Z"));
    fixture.resting = { a: { until: "2026-10-13T18:00:00Z", why: "signedOut" } };
    try {
      const host = render("notice");
      expect(host.querySelector("[data-account-carry] [data-sign-in-mark]")).not.toBeNull();
      expect(host.querySelector("[data-sleeping-dog]")).toBeNull();
      expect(host.querySelector("[data-recharge]")).toBeNull();
      expect(host.textContent).toBe("Running on Work");
    } finally {
      fixture.resting = { a: fixture.rest };
    }
  });

  it("keeps other notices as plain status rows", () => {
    const host = render("notice", false);
    expect(host.querySelector("[data-account-carry]")).toBeNull();
    expect(host.querySelector('[role="status"]')?.textContent).toBe("Running on Work");
  });
});

describe("a dog's status line while it works", () => {
  it("reads as a plain status row in the same style as other notices, marked as progress", () => {
    const message: Message = { id: "still", at: Date.now(), role: "bot", kind: "activity", tool: {
      name: "notice: Still on it: running the tests", ok: true, statusLine: "live", spoken: "running the tests",
    } };
    const host = document.createElement("div");
    host.innerHTML = renderToStaticMarkup(createElement(StatusActivityRow, { message }));
    const row = host.querySelector('[role="status"]');
    expect(row?.textContent).toBe("Still on it: running the tests");
    expect(row?.hasAttribute("data-status-line")).toBe(true);
    expect(row?.className).toContain("bg-panel");
    expect(render("notice", false).querySelector("[data-status-line]")).toBeNull();
  });
});

describe("Continue after time runs out", () => {
  const offer: Message = { id: "offer", at: Date.now(), role: "bot", kind: "activity", tool: {
    name: "notice: Ran out of time after 4 hours. Continue?", ok: true, resume: { handoffId: "root-1" },
  } };
  it("says what happened in plain words and offers one Continue button", () => {
    const host = document.createElement("div");
    host.innerHTML = renderToStaticMarkup(createElement(StatusActivityRow, { message: offer }));
    expect(host.querySelector("[data-continue-work]")?.textContent).toBe("Ran out of time after 4 hours.Continue");
    expect(host.querySelectorAll("[data-continue-work-button]")).toHaveLength(1);
    expect(host.textContent).not.toMatch(/stopped by user|the user/i);
  });
  it("asks the server to resume the same work, and shows its refusal if it cannot", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => { root.render(createElement(StatusActivityRow, { message: offer })); });
    await act(async () => { host.querySelector<HTMLButtonElement>("[data-continue-work-button]")!.click(); });
    expect(fixture.api).toHaveBeenCalledWith("/api/handoffs/root-1/continue", { method: "POST" });
    fixture.api.mockRejectedValueOnce(new Error("This work was already continued."));
    await act(async () => { root.render(createElement(StatusActivityRow, { key: "again", message: { ...offer, id: "offer-2" } })); });
    await act(async () => { host.querySelector<HTMLButtonElement>("[data-continue-work-button]")!.click(); });
    expect(host.querySelector("[data-continue-work-error]")?.textContent).toBe("This work was already continued.");
    await act(async () => { root.unmount(); });
    host.remove();
  });
});

describe("what a dog did without asking", () => {
  const entries = [
    { tool: "Mac", action: "texted Dana", detail: "Saturday at 10", skipped: "asks before anything that could send a message from your Mac", at: 1 },
    { tool: "Shell", action: "ran git push origin claude/x", reason: "Publish the fix", skipped: "asks before it pushes code without running its checks", at: 2 },
  ];
  const message = (tool: Message["tool"]): Message => ({ id: "went", at: 1, role: "bot", kind: "activity", tool });

  it("is one quiet line, closed until it is tapped, then lists the tool, what, why and the ask it skipped", async () => {
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => root.render(createElement(StatusActivityRow, { message: message({ name: "notice: 2 without asking", ok: true, wentAhead: entries }) })));
    const button = host.querySelector("[data-went-ahead] button")!;
    expect(button.textContent).toBe("2 without asking");
    expect(host.querySelector("[data-went-ahead-list]")).toBeNull();
    await act(async () => (button as HTMLButtonElement).click());
    expect(host.querySelector("[data-went-ahead-list]")?.textContent).toBe(
      "Mac · texted DanaSaturday at 10Usually asks before anything that could send a message from your MacShell · ran git push origin claude/xWhy: Publish the fixUsually asks before it pushes code without running its checks",
    );
    await act(async () => root.unmount());
    host.remove();
  });

  it("folds nine rows written before this into one line, 9 without asking, that opens to each command once with how many times it ran", async () => {
    const commands = [...Array<string>(6).fill("node scripts/shot-tmp.mjs"), "node scripts/probe-tmp.mjs", "node scripts/probe-tmp.mjs", "python3 -c 'print(1)'"];
    const rows = groupTranscript([
      { id: "ask", at: 1, role: "user", kind: "text", text: "take the screenshots again" },
      ...commands.map((command, index) => ({ ...message({ name: `notice: Full access, so it went ahead without asking: send a message from your Mac (${command}).`, ok: true }), id: `went-${index}`, at: 2 + index })),
    ]).flatMap((item) => (item.kind === "message" && item.message.role === "bot" ? [item.message] : []));
    expect(rows).toHaveLength(1);
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => root.render(createElement(StatusActivityRow, { message: rows[0]! })));
    const button = host.querySelector<HTMLButtonElement>("[data-went-ahead] button")!;
    expect(button.textContent).toBe("9 without asking");
    await act(async () => button.click());
    expect([...host.querySelectorAll("[data-went-ahead-list] li")].map((entry) => entry.textContent)).toEqual([
      "send a message from your Mac×6node scripts/shot-tmp.mjs",
      "send a message from your Mac×2node scripts/probe-tmp.mjs",
      "send a message from your Macpython3 -c 'print(1)'",
    ]);
    await act(async () => root.unmount());
    host.remove();
  });

  it("shows a row written before this as the same short line", () => {
    const host = document.createElement("div");
    host.innerHTML = renderToStaticMarkup(createElement(StatusActivityRow, { message: message({ name: "notice: Full access, so it went ahead without asking: run a command on your Mac (ls -la).", ok: true }) }));
    expect(host.querySelector("[data-went-ahead] button")?.textContent).toBe("Without asking · run a command on your Mac");
  });
});
