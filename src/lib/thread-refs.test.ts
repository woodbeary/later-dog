import { describe, expect, it } from "vitest";
import { looksLikeThreadRefUrl, threadRefUrl } from "./thread-refs";

describe("legacy thread links", () => {
  it("writes the source-conversation link the server still sends", () => {
    expect(threadRefUrl({ botId: "scout", threadId: "a b" })).toBe("laterdog://thread/a%20b?bot=scout");
  });

  it("recognizes old thread links so chat shows them as plain text", () => {
    expect(looksLikeThreadRefUrl(" LaterDog://thread/qa?bot=scout")).toBe(true);
    expect(looksLikeThreadRefUrl("https://example.com/thread/qa")).toBe(false);
  });
});
