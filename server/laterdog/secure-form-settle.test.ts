import { describe, expect, it } from "vitest";
import { formsAnsweredLater, settleFormsAnsweredInChat, typedByPerson, type SettleChat, type SettleMessage } from "./secure-form-settle.ts";

const PERSON = { name: "later.dog for iPhone", id: "p_person" };
const form = (id: string, status = "open"): SettleMessage => ({ id, role: "bot", kind: "secret", secureForm: { status } });
const said = (id: string): SettleMessage => ({ id, role: "bot", kind: "text" });
const typed = (id: string): SettleMessage => ({ id, role: "user", kind: "text", sender: PERSON });

describe("forms the person already answered by typing", () => {
  it("counts only text the person typed on a signed-in device", () => {
    expect(typedByPerson(typed("m1"))).toBe(true);
    expect(typedByPerson({ id: "letter", role: "user", kind: "text" })).toBe(false);
    expect(typedByPerson({ id: "peer", role: "user", kind: "text", sender: PERSON, peerAsk: true })).toBe(false);
    expect(typedByPerson({ id: "voice", role: "user", kind: "voice", sender: PERSON })).toBe(false);
    expect(typedByPerson({ ...said("bot"), sender: PERSON })).toBe(false);
  });

  it("finds an open form the person typed after, and leaves one they have not answered", () => {
    expect(formsAnsweredLater([form("f1"), said("b1"), typed("m1"), said("b2")])).toEqual(["f1"]);
    expect(formsAnsweredLater([typed("m1"), form("f1"), said("b1")])).toEqual([]);
    expect(formsAnsweredLater([form("f1"), typed("m1"), form("f2")])).toEqual(["f1"]);
    expect(formsAnsweredLater([form("f1"), form("f2"), typed("m1")])).toEqual(["f1", "f2"]);
  });

  it("leaves forms that are already settled or followed only by a dog's message", () => {
    expect(formsAnsweredLater([form("f1", "filled"), typed("m1")])).toEqual([]);
    expect(formsAnsweredLater([form("f1", "dismissed"), typed("m1")])).toEqual([]);
    expect(formsAnsweredLater([form("f1"), { id: "letter", role: "user", kind: "text" }])).toEqual([]);
    expect(formsAnsweredLater([])).toEqual([]);
  });

  it("closes the answered forms chat by chat and counts what closed", () => {
    const chats: SettleChat[] = [{ botId: "dog-1", threadId: "t1" }, { botId: "dog-1", threadId: "t2" }, { botId: "dog-2", threadId: "t3" }];
    const tails: Record<string, SettleMessage[]> = {
      t1: [form("f1"), typed("m1")],
      t2: [form("f2")],
      t3: [form("f3"), form("f4"), typed("m2")],
    };
    const asked: [string, readonly string[]][] = [];
    const closed = settleFormsAnsweredInChat({
      chats: () => chats,
      tail: (threadId) => tails[threadId] ?? [],
      close: (chat, ids) => { asked.push([chat.threadId, ids]); return chat.threadId === "t3" ? 1 : ids.length; },
    });
    expect(asked).toEqual([["t1", ["f1"]], ["t3", ["f3", "f4"]]]);
    expect(closed).toBe(2);
  });
});
