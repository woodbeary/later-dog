import { describe, expect, it } from "vitest";
import { initialState, reducer, type AppState, type Bot, type Group, type Message } from "./store";

const CAFE = "https://bluebottlecoffee.com/cafes";
const GONE = "https://gone.example/";
const answers = { [CAFE]: { url: CAFE, title: "Blue Bottle cafes" }, [GONE]: null };
const reply: Message = { id: "reply", role: "bot", kind: "text", text: `Try ${CAFE} or ${GONE}`, at: 2 };
const other: Message = { id: "other", role: "user", kind: "text", text: "Coffee?", at: 1 };
const olive = {
  id: "olive", threadId: "main", name: "Olive", title: "", description: "", color: "yellow", notifications: true, unread: false, busy: false,
  messages: [other, reply], activeLeafId: "reply", modelSelection: { instanceId: "claude", model: "m" },
  tasks: [{ threadId: "main", title: "Olive", createdAt: 0 }, { threadId: "errands", title: "Errands", createdAt: 1 }],
} as unknown as Bot;
const room = { id: "room", threadId: "room-thread", name: "Room", memberIds: ["olive"], defaultResponder: "all", bulletin: "", unread: false, createdAt: 0, messages: [other, reply] } as unknown as Group;
const base: AppState = { ...initialState, bots: [olive], groups: [room], selectedId: "olive" };
const learned = (threadId: string) => ({ type: "linkPreviewsLearned" as const, threadId, messageId: "reply", linkPreviews: answers });

describe("what the home learned a reply's links show", () => {
  it("lands on that reply in a dog's chat and in a room, and nowhere else", () => {
    const state = reducer(reducer(base, learned("main")), learned("room-thread"));
    expect(state.bots[0]!.messages).toEqual([other, { ...reply, linkPreviews: answers }]);
    expect(state.groups[0]!.messages).toEqual([other, { ...reply, linkPreviews: answers }]);
    expect(state.bots[0]!.messages[0]).toBe(other);
    expect(reducer(base, learned("nobody's-thread"))).toBe(base);
  });

  it("waits with a task the dog is not showing and lands when the task is shown", () => {
    const added = reducer(base, { type: "messageAdded", threadId: "errands", message: reply });
    const told = reducer(added, learned("errands"));
    expect(told.bots[0]!.messages).toEqual([other, reply]);
    const shown = reducer(told, { type: "taskSwitched", bot: { ...olive, threadId: "errands", messages: [], activeLeafId: null } });
    expect(shown.bots[0]!.messages).toEqual([{ ...reply, linkPreviews: answers }]);
  });

  it("lands in an open task", () => {
    const open = reducer(reducer(base, { type: "openTask", botId: "olive", threadId: "errands" }), { type: "taskLoaded", threadId: "errands", messages: [other, reply], hasMore: false, activeLeafId: "reply" });
    const told = reducer(open, learned("errands"));
    expect(told.taskView?.messages).toEqual([other, { ...reply, linkPreviews: answers }]);
    expect(reducer(open, { ...learned("errands"), messageId: "not-loaded" }).taskView).toBe(open.taskView);
  });
});
