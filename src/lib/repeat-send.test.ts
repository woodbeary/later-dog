import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { guardAfterEdit, isRepeatSend, REPEAT_SEND_MS, type LastSend } from "./repeat-send";

const last: LastSend = { body: "Feed the dog at six", at: 1_000 };

describe("Enter pressed twice, or Send clicked twice, quickly", () => {
  it("sends the message once while the box clears", () => {
    expect(isRepeatSend(last, "Feed the dog at six", 1_040)).toBe(true);
    expect(isRepeatSend(guardAfterEdit(last, ""), "Feed the dog at six", 1_200)).toBe(true);
  });

  it("sends the same words again once they are typed again, or after a moment", () => {
    expect(guardAfterEdit(guardAfterEdit(last, ""), "F")).toBeNull();
    expect(isRepeatSend(last, "Feed the dog at six", 1_000 + REPEAT_SEND_MS)).toBe(false);
  });

  it("sends different words at once", () => {
    expect(isRepeatSend(last, "And the cat", 1_010)).toBe(false);
  });

  it("is checked in the composer's send before anything goes out, and a failed send lifts it", () => {
    const composer = readFileSync(new URL("../components/Composer.tsx", import.meta.url), "utf8");
    expect(composer).toContain("if (isRepeatSend(lastSend.current, body, Date.now())) return;");
    expect(composer.match(/lastSend\.current = null;\n\s+restoreDraft\(sentDraft\);/g)).toHaveLength(2);
  });
});
