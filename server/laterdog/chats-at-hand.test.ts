import { describe, expect, it } from "vitest";
import { ChatsAtHand } from "./chats-at-hand.ts";

function home(held: string[] = []) {
  const here = new Set(held);
  const brought: string[] = [];
  const finish = new Map<string, (keep: boolean) => void>();
  const chats = new ChatsAtHand({
    atHand: (threadId) => here.has(threadId),
    bring: (threadId) => {
      brought.push(threadId);
      return new Promise<void>((resolve) => finish.set(threadId, (keep) => { if (keep) here.add(threadId); resolve(); }));
    },
  });
  return { chats, brought, finish: async (threadId: string, keep = true) => { finish.get(threadId)!(keep); await new Promise((resolve) => setImmediate(resolve)); } };
}

describe("chats a timer reads only once they are at hand", () => {
  it("answers at once for chats already held, and starts nothing", () => {
    const { chats, brought } = home(["child", "parent"]);
    expect(chats.ready(["child", "parent"])).toBe(true);
    expect(brought).toEqual([]);
  });

  it("says not yet for a chat still coming back, and brings it off the main thread once however often it is asked", async () => {
    const { chats, brought, finish } = home(["parent"]);
    expect(chats.ready(["child", "parent"])).toBe(false);
    expect(chats.ready(["child", "parent"])).toBe(false);
    expect(chats.ready(["child"])).toBe(false);
    expect(brought).toEqual(["child"]);
    await finish("child");
    expect(chats.ready(["child", "parent"])).toBe(true);
    expect(brought).toEqual(["child"]);
  });

  it("does not keep bringing a chat that came back but could not be held", async () => {
    const { chats, brought, finish } = home();
    expect(chats.ready(["huge"])).toBe(false);
    await finish("huge", false);
    expect(chats.ready(["huge"])).toBe(false);
    expect(chats.ready(["huge"])).toBe(false);
    expect(brought).toEqual(["huge"]);
  });
});
