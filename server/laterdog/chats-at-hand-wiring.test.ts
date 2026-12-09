import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const index = readFileSync(new URL("../index.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");

function body(start: string, end: string): string {
  const from = index.indexOf(start);
  expect(from).toBeGreaterThanOrEqual(0);
  const to = index.indexOf(end, from + start.length);
  expect(to).toBeGreaterThan(from);
  return index.slice(from, to);
}

describe("whole chats are brought back off the main thread before a send or a timer reads them", () => {
  it("a direct send waits for its chat to come back before it looks for an earlier copy of itself", () => {
    const send = body("async function acceptDirectSend(", "\n}\n");
    const brought = send.indexOf("await readChatHistory(threadId);");
    expect(brought).toBeGreaterThanOrEqual(0);
    expect(brought).toBeLessThan(send.indexOf("landedDirectSend("));
  });

  it("a room send waits for its chat to come back before it looks for an earlier copy of itself", () => {
    const send = body("sendId ? `group:${group.id}:${threadId}:${sendId}` : undefined,", "spendCapRefusal()");
    const brought = send.indexOf("await readChatHistory(threadId);");
    expect(brought).toBeGreaterThanOrEqual(0);
    expect(brought).toBeLessThan(send.indexOf("landedSend({"));
  });

  it("the needs-you timer reads a helper's chats only once they are at hand", () => {
    const sync = body("function syncDelegatedNeedsYou(", "\n}\n");
    const ready = sync.indexOf("chatsAtHand.ready(");
    expect(ready).toBeGreaterThanOrEqual(0);
    expect(ready).toBeLessThan(sync.indexOf("forwardNeedsYou("));
  });
});
