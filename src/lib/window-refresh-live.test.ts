import { describe, expect, it } from "vitest";
import { changeDraftAttachmentPending } from "./drafts";
import { holdReloads } from "./reload-guard";
import { speaker } from "./tts";
import { startWindowRefresh, windowRefresh } from "./window-refresh";
import { reloadWouldCut } from "./window-refresh-live";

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
