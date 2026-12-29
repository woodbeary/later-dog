import { describe, expect, it } from "vitest";
import { saidAsUpdating } from "./update-wait.ts";

const queues = {
  chat: [{ queueId: "a", text: "first", reason: "capacity" as const }, { queueId: "b", text: "second" }],
  room: [{ queueId: "c", text: "third", reason: "group-turn" as const }],
};

describe("a message queued while later.dog updates", () => {
  it("says the update is why it waits, not a limit on the dog's chats", () => {
    expect(saidAsUpdating(queues, true)).toEqual({
      chat: [{ queueId: "a", text: "first", reason: "updating" }, { queueId: "b", text: "second" }],
      room: queues.room,
    });
  });

  it("keeps the dog's chat limit as the reason otherwise", () => {
    expect(saidAsUpdating(queues, false)).toBe(queues);
  });
});
