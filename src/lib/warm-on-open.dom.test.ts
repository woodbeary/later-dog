// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { WARM_AGAIN_MS, createChatWarmer } from "./warm-on-intent";
import { warmWhileOpen } from "./warm-on-open";

function setVisibility(state: DocumentVisibilityState) {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
}

describe("warming a chat when it opens or the window comes back", () => {
  it("asks the home as soon as the chat opens, again when the window comes back after a while, and stops when the chat closes", () => {
    let clock = 0;
    const sent: string[] = [];
    const warmer = createChatWarmer(async (botId, threadId) => { sent.push(`${botId}/${threadId}`); }, () => clock);
    setVisibility("visible");
    const close = warmWhileOpen(warmer, "task", "thread-task");
    expect(sent).toEqual(["task/thread-task"]);
    clock += 1_000;
    window.dispatchEvent(new Event("focus"));
    expect(sent).toHaveLength(1);
    clock += WARM_AGAIN_MS;
    window.dispatchEvent(new Event("focus"));
    expect(sent).toHaveLength(2);
    close();
    clock += WARM_AGAIN_MS;
    window.dispatchEvent(new Event("focus"));
    document.dispatchEvent(new Event("visibilitychange"));
    expect(sent).toHaveLength(2);
  });

  it("waits while the window is hidden and asks when it shows again", () => {
    const sent: string[] = [];
    const warmer = createChatWarmer(async (botId, threadId) => { sent.push(`${botId}/${threadId}`); });
    setVisibility("hidden");
    const close = warmWhileOpen(warmer, "task", "thread-task");
    expect(sent).toEqual([]);
    setVisibility("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    expect(sent).toEqual(["task/thread-task"]);
    close();
  });
});
