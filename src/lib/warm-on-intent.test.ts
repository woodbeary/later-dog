import { describe, expect, it } from "vitest";
import { WARM_AGAIN_MS, createChatWarmer } from "./warm-on-intent";

describe("warming a chat's engine from the composer", () => {
  it("asks the home once per chat while the person focuses and types, again after a quiet while, and never for a group", () => {
    let clock = 0;
    const sent: string[] = [];
    const warmer = createChatWarmer(async (botId, threadId) => { sent.push(`${botId}/${threadId}`); }, () => clock);
    expect(warmer.intent("dog", "t1")).toBe(true);
    clock += 1_000;
    expect(warmer.intent("dog", "t1")).toBe(false);
    expect(warmer.intent("dog", "t2")).toBe(true);
    expect(warmer.intent(undefined, "t3")).toBe(false);
    expect(warmer.intent("dog", "")).toBe(false);
    clock += WARM_AGAIN_MS;
    expect(warmer.intent("dog", "t1")).toBe(true);
    expect(sent).toEqual(["dog/t1", "dog/t2", "dog/t1"]);
  });

  it("never lets a failed call reach the composer", async () => {
    const warmer = createChatWarmer(() => Promise.reject(new Error("home asleep")));
    expect(warmer.intent("dog", "t1")).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
});
