import { describe, expect, it } from "vitest";
import { chatCovered, personIsLooking, readWhenBack } from "./viewing";

const glance = (focused: boolean, visibilityState: DocumentVisibilityState = "visible") => ({ hasFocus: () => focused, visibilityState });

const pepper = (unread: boolean) => ({
  id: "pepper",
  threadId: "pepper-b",
  tasks: [{ threadId: "pepper-a", unread: true }, { threadId: "pepper-b", unread }],
});

describe("finished work the person has not looked at yet", () => {
  it("counts as seen only while the window is focused and visible", () => {
    expect(personIsLooking(glance(true))).toBe(true);
    expect(personIsLooking(glance(false))).toBe(false);
    expect(personIsLooking(glance(true, "hidden"))).toBe(false);
  });

  it("is marked read once the person comes back to the open chat", () => {
    expect(readWhenBack({ selectedId: "pepper", bots: [pepper(true)], groups: [] })).toEqual({
      path: "/api/bots/pepper/read",
      body: JSON.stringify({ threadId: "pepper-b" }),
    });
    expect(readWhenBack({ selectedId: "room", bots: [], groups: [{ id: "room", unread: true }] })).toEqual({
      path: "/api/groups/room/read",
    });
  });

  it("stays unread while Routines covers the open chat", () => {
    expect(readWhenBack({ selectedId: "pepper", bots: [pepper(true)], groups: [], routinesOpen: true })).toBeNull();
    expect(readWhenBack({ selectedId: "room", bots: [], groups: [{ id: "room", unread: true }], routinesOpen: true })).toBeNull();
    expect(readWhenBack({ selectedId: "pepper", bots: [pepper(true)], groups: [], routinesOpen: false })).not.toBeNull();
  });

  it("leaves the covered chat unread while a side chat is open, and reads the side chat instead", () => {
    const side = { botId: "pepper", threadId: "pepper-a" };
    expect(chatCovered({ taskView: side }, "pepper-b")).toBe(true);
    expect(chatCovered({ taskView: side }, "pepper-a")).toBe(false);
    expect(chatCovered({ taskView: side })).toBe(true);
    expect(chatCovered({ taskView: null }, "pepper-b")).toBe(false);
    expect(readWhenBack({ selectedId: "pepper", bots: [pepper(true)], groups: [], taskView: side })).toEqual({
      path: "/api/bots/pepper/read",
      body: JSON.stringify({ threadId: "pepper-a" }),
    });
    expect(readWhenBack({ selectedId: "room", bots: [], groups: [{ id: "room", unread: true }], taskView: side })).toBeNull();
  });

  it("stays unread when the open chat is not the one with news", () => {
    expect(readWhenBack({ selectedId: "pepper", bots: [pepper(false)], groups: [] })).toBeNull();
    expect(readWhenBack({ selectedId: null, bots: [pepper(true)], groups: [] })).toBeNull();
    expect(readWhenBack({ selectedId: "room", bots: [], groups: [{ id: "room", unread: false }] })).toBeNull();
  });
});
