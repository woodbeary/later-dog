import { describe, expect, it } from "vitest";
import { changeDraftAttachmentPending } from "./drafts";
import { holdReloads } from "./reload-guard";
import { speaker } from "./tts";
import { startWindowRefresh, windowRefresh } from "./window-refresh";
import { refreshedReport, reloadWouldCut } from "./window-refresh-live";

describe("the report of a window that reloaded itself", () => {
  const arrival = { from: "/assets/index-A.js", to: "/assets/index-B.js", why: "out-of-focus" as const, waitedMs: 134_600, reached: true };

  it("is one journal entry with what it left, what it reached, why and after how long", () => {
    expect(refreshedReport(arrival, "0.3.50", true)).toEqual({
      source: "desktop",
      kind: "window.refreshed",
      app: "0.3.50",
      note: "an open window reloaded itself onto newer window code",
      fields: { from: "/assets/index-A.js", to: "/assets/index-B.js", why: "out-of-focus", waitedSeconds: 135, reached: true, shell: "app" },
    });
  });

  it("says so when the reload left it on older code, and when it runs in a browser", () => {
    const report = refreshedReport({ ...arrival, reached: false }, "0.3.50", false);
    expect(report.note).toBe("an open window reloaded itself and still runs older window code");
    expect(report.fields).toMatchObject({ reached: false, shell: "browser" });
  });

  it("fits what the journal takes from a window", () => {
    const report = refreshedReport({ ...arrival, from: `/assets/${"a".repeat(300)}.js` }, "v".repeat(200), true);
    expect(report.app).toHaveLength(80);
    for (const [name, value] of Object.entries(report.fields)) {
      expect(name).toMatch(/^[A-Za-z][A-Za-z0-9_]{0,31}$/);
      if (typeof value === "string") expect(value.length).toBeLessThanOrEqual(160);
    }
    expect(report.kind).toMatch(/^[a-z][a-z0-9-]*(\.[a-z0-9-]+){0,4}$/);
  });
});

describe("what a reload of the window would cut", () => {
  it("is nothing while the window is at rest", () => {
    expect(reloadWouldCut()).toBe(false);
  });

  it("is dictation being recorded or written out", () => {
    const release = holdReloads();
    expect(reloadWouldCut()).toBe(true);
    release();
    expect(reloadWouldCut()).toBe(false);
  });

  it("is a file still going up", () => {
    changeDraftAttachmentPending("bot-1", true);
    expect(reloadWouldCut()).toBe(true);
    changeDraftAttachmentPending("bot-1", false);
    expect(reloadWouldCut()).toBe(false);
  });

  it("is a voice note being played", () => {
    const release = speaker.claimExternalVoice(() => {});
    expect(reloadWouldCut()).toBe(true);
    release();
    expect(reloadWouldCut()).toBe(false);
  });

  it("is what the window's refresh is started with, and there is no refresh before that or outside a browser", () => {
    expect(windowRefresh()).toBeNull();
    expect(startWindowRefresh(reloadWouldCut)).toBeNull();
    expect(windowRefresh()).toBeNull();
  });
});
