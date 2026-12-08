import { describe, expect, it } from "vitest";
import { runKey } from "./computer-runs.ts";
import type { PreviewLinkView, PreviewOpenInput } from "./preview-link-wire.ts";
import {
  NO_COMPUTER_YET, PREVIEW_WAKE_BUDGET_MS, STILL_WAKING, handlePreviewLink, listText, previewFolder,
  type PreviewComputer, type PreviewLinkDeps, type PreviewLinkRequest,
} from "./preview-links.ts";

const URL_ = "https://abcdefghijklmnopqrstuvwxyz234567abcdefghijkl.laterdog.page/";

function view(overrides: Partial<PreviewLinkView> = {}): PreviewLinkView {
  return { id: "pv_abcdefghijkl", url: URL_, port: 5173, command: "pnpm dev", cwd: "/home/dog/site", createdAt: "2026-12-07T20:00:00.000Z", serving: { state: "answering" }, ...overrides };
}

function desk(answer: Partial<{ opened: { preview: PreviewLinkView; created: boolean }; links: PreviewLinkView[]; none: boolean; fails: unknown }> = {}) {
  const calls: Array<{ wake: false | { budgetMs: number; wanted?: () => boolean } }> = [];
  const opened: PreviewOpenInput[] = [];
  const closed: string[] = [];
  const computer: PreviewComputer = {
    id: "cmp_abc",
    async open(input) { opened.push(input); if (answer.fails) throw answer.fails; return answer.opened ?? { preview: view(), created: true }; },
    async list() { return answer.links ?? []; },
    async close(id) { closed.push(id); },
  };
  const deps: PreviewLinkDeps = {
    async computer(_botId, wake) { calls.push({ wake }); return answer.none ? null : computer; },
  };
  return { deps, calls, opened, closed };
}

const ask = (body: Record<string, unknown>, extra: Partial<PreviewLinkRequest> = {}): PreviewLinkRequest =>
  ({ botId: "dog-1", body, workingFolder: "/data/work/dog-1", ...extra });

describe("where a fixed link starts its server", () => {
  it("uses the copy run_on_computer keeps of the same folder and subdir", () => {
    expect(previewFolder(ask({ folder: "/data/work/dog-1/quiz" }), {})).toEqual({ ok: true, cwd: `/home/dog/runs/${runKey("/data/work/dog-1/quiz")}` });
    expect(previewFolder(ask({ subdir: "web/" }), {})).toEqual({ ok: true, cwd: `/home/dog/runs/${runKey("/data/work/dog-1")}/web` });
  });

  it("takes a folder already on the computer as it is", () => {
    expect(previewFolder(ask({ folder: "~/quiz" }), {})).toEqual({ ok: true, cwd: "~/quiz" });
    expect(previewFolder(ask({ folder: "/home/dog/quiz", subdir: "dist" }), {})).toEqual({ ok: true, cwd: "/home/dog/quiz/dist" });
  });

  it("uses an assigned work folder where it lives on the computer", () => {
    const assigned = { managedPath: () => "/data/folders/dog-1/site", managedScope: () => ({ owner: "dog-1", id: "dog", path: "/data/folders/dog-1" }) };
    expect(previewFolder(ask({ folder: "/data/work/dog-1/site" }), assigned)).toEqual({ ok: true, cwd: "/data/folders/dog-1/site" });
  });

  it("refuses a subdir that climbs out and a missing folder, in plain words", () => {
    expect(previewFolder(ask({ subdir: "../other" }), {})).toEqual({ ok: false, error: "subdir must be a folder inside folder." });
    expect(previewFolder(ask({}, { workingFolder: null }), {})).toMatchObject({ ok: false, error: expect.stringMatching(/^Pass folder/) });
  });
});

describe("the preview_link tool", () => {
  it("wakes the dog's computer, starts the server and hands back one link that stays the same", async () => {
    const { deps, calls, opened } = desk();
    const answer = await handlePreviewLink(ask({ port: 5173, command: " pnpm dev --host 0.0.0.0 ", folder: "~/quiz", name: "Email Arena" }), deps);
    expect(calls).toEqual([{ wake: { budgetMs: PREVIEW_WAKE_BUDGET_MS } }]);
    expect(opened).toEqual([{ port: 5173, command: "pnpm dev --host 0.0.0.0", cwd: "~/quiz", name: "Email Arena", start: true }]);
    expect(answer.status).toBe(200);
    expect(answer.failed).toBeUndefined();
    expect(answer.text).toContain(`Ready: ${URL_}`);
    expect(answer.text).toMatch(/This link stays the same\. When your computer sleeps or restarts, opening it wakes the computer/);
    expect(answer.text).toMatch(/never a trycloudflare\.com or other tunnel address/);
  });

  it("says the same link carries on when the command changes", async () => {
    const { deps } = desk({ opened: { preview: view(), created: false } });
    const answer = await handlePreviewLink(ask({ port: 5173, command: "pnpm preview", folder: "~/quiz" }), deps);
    expect(answer.text).toMatch(/This is the same link as before; the person doesn't need a new one\./);
  });

  it("shows the dog why the server didn't start, with the end of its output, and marks the call failed", async () => {
    const failed = view({ serving: { state: "failed", reason: "The command stopped with exit code 127.", log: "sh: vite: command not found" } });
    const { deps } = desk({ opened: { preview: failed, created: true } });
    const answer = await handlePreviewLink(ask({ port: 5173, command: "vite", folder: "~/quiz" }), deps);
    expect(answer.failed).toBe(true);
    expect(answer.text).toContain("The page didn't start: The command stopped with exit code 127.");
    expect(answer.text).toContain("End of its output:\nsh: vite: command not found");
    expect(answer.text).toMatch(/Don't share it until it answers\./);
  });

  it("says a page still starting shows a Starting page meanwhile", async () => {
    const { deps } = desk({ opened: { preview: view({ serving: { state: "starting" } }), created: true } });
    const answer = await handlePreviewLink(ask({ port: 5173, command: "pnpm dev", folder: "~/quiz" }), deps);
    expect(answer.failed).toBeUndefined();
    expect(answer.text).toMatch(/still starting on port 5173; the link shows a Starting page until it answers/);
  });

  it("refuses a bad port or a missing command before touching the computer", async () => {
    const { deps, calls } = desk();
    expect(await handlePreviewLink(ask({ port: 80, command: "x", folder: "~/q" }), deps)).toMatchObject({ status: 400, error: expect.stringMatching(/^Pass port/) });
    expect(await handlePreviewLink(ask({ port: 5173, folder: "~/q" }), deps)).toMatchObject({ status: 400, error: expect.stringMatching(/^Pass command/) });
    expect(await handlePreviewLink(ask({ port: 5173, command: "x".repeat(2001), folder: "~/q" }), deps)).toMatchObject({ status: 400 });
    expect(await handlePreviewLink(ask({ action: "share" }), deps)).toMatchObject({ status: 400 });
    expect(calls).toEqual([]);
  });

  it("makes no link once the turn has ended", async () => {
    const { deps, opened } = desk();
    const answer = await handlePreviewLink(ask({ port: 5173, command: "pnpm dev", folder: "~/q" }, { active: () => false }), deps);
    expect(answer).toEqual({ status: 409, error: "This turn ended before the link was made." });
    expect(opened).toEqual([]);
  });

  it("lists links without waking the computer", async () => {
    const { deps, calls } = desk({ links: [view({ name: "Email Arena" }), view({ id: "pv_bcdefghijklm", port: 8000, serving: { state: "asleep" } })] });
    const answer = await handlePreviewLink(ask({ action: "list" }), deps);
    expect(calls).toEqual([{ wake: false }]);
    expect(answer.text).toBe([
      `Email Arena: ${URL_} (port 5173, the page answers; id pv_abcdefghijkl)`,
      `Port 8000: ${URL_} (port 8000, the computer is asleep; opening the link wakes it and starts the page; id pv_bcdefghijklm)`,
    ].join("\n"));
    expect(listText([])).toBe("You have no fixed links.");
    expect((await handlePreviewLink(ask({ action: "list" }), desk({ none: true }).deps)).text).toBe(NO_COMPUTER_YET);
  });

  it("closes a link by its id for good", async () => {
    const { deps, closed, calls } = desk();
    expect(await handlePreviewLink(ask({ action: "close", id: "nope" }), deps)).toMatchObject({ status: 400 });
    const answer = await handlePreviewLink(ask({ action: "close", id: "pv_abcdefghijkl" }), deps);
    expect(closed).toEqual(["pv_abcdefghijkl"]);
    expect(calls).toEqual([{ wake: false }]);
    expect(answer.text).toMatch(/^Closed\./);
  });

  it("passes on the computers service's own words and says when the computer is still waking", async () => {
    const off = Object.assign(new Error("Fixed preview links are not switched on for this service yet."), { httpStatus: 503, code: "previews_off" });
    expect(await handlePreviewLink(ask({ port: 5173, command: "pnpm dev", folder: "~/q" }), desk({ fails: off }).deps))
      .toEqual({ status: 503, error: "Fixed preview links are not switched on for this service yet." });
    const waking: PreviewLinkDeps = { async computer() { throw Object.assign(new Error("your cloud computer is still starting, so nothing was run yet"), { code: "still_starting" }); } };
    expect(await handlePreviewLink(ask({ port: 5173, command: "pnpm dev", folder: "~/q" }), waking)).toEqual({ status: 409, error: STILL_WAKING });
  });
});
