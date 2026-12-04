import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { draftKey, guardAfterEdit, isRepeatSend, REPEAT_SEND_MS, type LastSend } from "./repeat-send";

const sent = draftKey("Feed the dog at six", []);
const last: LastSend = { key: sent, at: 1_000 };

describe("Enter pressed twice, or Send clicked twice, quickly", () => {
  it("sends the message once while the box clears", () => {
    expect(isRepeatSend(last, sent, 1_040)).toBe(true);
    expect(isRepeatSend(guardAfterEdit(last, draftKey("", [])), sent, 1_200)).toBe(true);
  });

  it("sends the same words again once they are typed again, or after a moment", () => {
    expect(guardAfterEdit(guardAfterEdit(last, draftKey("", [])), draftKey("F", []))).toBeNull();
    expect(isRepeatSend(last, sent, 1_000 + REPEAT_SEND_MS)).toBe(false);
  });

  it("sends different words, or the same words with another file, at once", () => {
    expect(isRepeatSend(last, draftKey("And the cat", []), 1_010)).toBe(false);
    expect(isRepeatSend(last, draftKey("Feed the dog at six", ["file-2"]), 1_010)).toBe(false);
  });

  it("reads a file that is still going up without needing its saved path", () => {
    expect(draftKey("", ["upload-1"])).not.toBe("");
    expect(draftKey("  ", [])).toBe("");
  });

  it("is checked in the composer's send before anything goes out, and a failed send lifts it", () => {
    const composer = readFileSync(new URL("../components/Composer.tsx", import.meta.url), "utf8");
    expect(composer).toContain("if (isRepeatSend(lastSend.current, sendKey, Date.now())) return;");
    expect(composer.match(/lastSend\.current = null;\n\s+restoreDraft\(sentDraft\);/g)).toHaveLength(2);
  });
});
