import { describe, expect, it } from "vitest";

import { CONTINUE_AFTER_RESET, CONTINUE_AFTER_SWITCH } from "./account-battery.ts";
import { CONTINUE_AFTER_CONTEXT, START_FRESH_NOTE } from "./compaction-continue.ts";
import { PROMISE_NUDGE } from "./promise-nudge.ts";
import { restartPickupPrompt } from "./restart-pickup.ts";
import { STOPPED_HELPERS_NOTE, tellsToResumeHelpers } from "./resume-helpers.ts";
import { STUCK_NUDGE } from "./stuck-check.ts";

describe("the notes a carried-on turn gets about stopped helpers", () => {
  it("asks for stopped helpers to be resumed, a few at a time, with a new one only as the fallback", () => {
    expect(STOPPED_HELPERS_NOTE).toMatch(/If you have the SendMessage tool, do not start a stopped helper over/);
    expect(STOPPED_HELPERS_NOTE).toMatch(/one or two at a time/);
    expect(STOPPED_HELPERS_NOTE).toMatch(/start a new helper only if that message is refused/);
    expect(STOPPED_HELPERS_NOTE).toMatch(/Without SendMessage, start the unfinished work again/);
    expect(STOPPED_HELPERS_NOTE).not.toMatch(/[\]\n]/);
  });

  it("says it after an account switch, after a reset and after a restart", () => {
    for (const note of [CONTINUE_AFTER_SWITCH, CONTINUE_AFTER_RESET, restartPickupPrompt("Tidy the notes."), restartPickupPrompt("Tidy the notes.", "settings")]) {
      expect(note).toContain(STOPPED_HELPERS_NOTE);
    }
  });

  it("counts only those notes as a turn that resumes helpers, not a new request, a nudge or a rebuilt chat", () => {
    for (const note of [CONTINUE_AFTER_SWITCH, CONTINUE_AFTER_RESET, restartPickupPrompt("Tidy the notes.")]) {
      expect(tellsToResumeHelpers(note)).toBe(true);
    }
    for (const other of ["Tidy the notes.", PROMISE_NUDGE, STUCK_NUDGE, CONTINUE_AFTER_CONTEXT, START_FRESH_NOTE]) {
      expect(tellsToResumeHelpers(other)).toBe(false);
    }
  });
});
