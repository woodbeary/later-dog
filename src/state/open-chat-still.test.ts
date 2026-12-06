import { describe, expect, it } from "vitest";
import { initialState, reducer, type AppState, type Bot } from "./store";

const dog = (id: string): Bot => ({ id, name: id, color: "blue", threadId: `thread-${id}`, messages: [], unread: false }) as unknown as Bot;
const home = (extra: Partial<AppState> = {}): AppState => ({ ...initialState, bots: [dog("basil"), dog("juniper")], selectedId: "juniper", ...extra });

describe("opening a dog's chat", () => {
  it("leaves the dog's face to what the dog is doing, with no spin and no alert", () => {
    const opened = reducer(home(), { type: "select", id: "basil" });
    expect(opened.selectedId).toBe("basil");
    expect(opened.mascotMotion).toBeNull();
  });

  it("drops a beat the dog got in the background, so opening its chat never replays it", () => {
    const opened = reducer(home({ mascotMotion: { botId: "basil", nonce: 3, kind: "surprise" } }), { type: "select", id: "basil" });
    expect(opened.mascotMotion).toBeNull();
  });
});
