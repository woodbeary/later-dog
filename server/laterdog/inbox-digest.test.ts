import { describe, expect, it } from "vitest";
import { DIGEST_LETTER_CHARS, FYI_WAITING_LIMIT, digestBatch, FYI_PREAMBLE, fyiBusy, fyiWaiting, heldFyi, sentFyi, unreadFyis, withFyis, digestLine, digestTurnText, inboxBusy, needsYouReal, proxyStatus, shownActivity, type DigestNode } from "./inbox-digest.ts";

const node = (id: string, extra: Partial<DigestNode> = {}): DigestNode =>
  ({ id, botId: "lead", threadId: "lead-chat", parentId: `p-${id}`, status: "queued", createdAt: Number(id.replace(/\D/g, "")) || 0, ...extra });

describe("lead inbox digest", () => {
  it("folds only queued direct messages for the same chat, one per sending turn, oldest first, up to the cap", () => {
    const lead = node("n1");
    const others = [node("n5"), node("n3"), node("n4", { threadId: "other" }), node("n6", { groupId: "room" }), node("n7", { status: "running" }),
      node("n8", { retried: true }), node("n9", { parentId: undefined }), node("n2", { botId: "someone" }), node("n10")];
    expect(digestBatch(lead, [lead, ...others], () => false).map(n => n.id)).toEqual(["n3", "n5", "n10"]);
    expect(digestBatch(lead, [lead, ...others], () => false, 3).map(n => n.id)).toEqual(["n3", "n5"]);
    expect(digestBatch(lead, others, (n) => n.id === "n5").map(n => n.id)).toEqual(["n3", "n10"]);
    expect(digestBatch(node("g", { groupId: "room" }), others, () => false)).toEqual([]);
    expect(digestBatch(node("r", { status: "resume" }), others, () => false)).toEqual([]);
    const sameTurn = [node("s2", { parentId: "p-s1" }), node("s3", { parentId: "p-other" }), node("s4", { parentId: "p-other" })];
    expect(digestBatch(node("s1"), sameTurn, () => false).map(n => n.id)).toEqual(["s3"]);
  });

  it("neither leads nor joins a digest with a message that is due a turn of its own", () => {
    const others = [node("n2", { ownTurn: true }), node("n3")];
    expect(digestBatch(node("n1"), others, () => false).map(n => n.id)).toEqual(["n3"]);
    expect(digestBatch(node("n1", { ownTurn: true }), others, () => false)).toEqual([]);
  });

  it("writes one turn that lists every message with its sender and whether a reply is wanted", () => {
    const long = "x".repeat(DIGEST_LETTER_CHARS + 50);
    const text = digestTurnText([
      { id: "r1", from: "Drawer", text: "Lane done", wantsReply: true },
      { id: "r2", from: "Speed", text: long, wantsReply: false },
    ], "Peer content.");
    expect(text).toContain("2 teammate messages");
    expect(text).toContain("[1/2] request r1 from Drawer\nLane done");
    expect(text).toContain("[2/2] request r2 from Speed (no reply wanted)");
    expect(text).toContain("1 of them do not wait");
    expect(text).toContain("The person's own messages in this chat always come before this digest.");
    expect(text).not.toContain(long);
    expect(digestLine(["Drawer", "Speed", "Drawer", "Cushion", "Asker"])).toBe("Read 5 messages together from Drawer, Speed, Cushion and 1 more");
  });

  it("answers busy with a typed reason when the inbox or one sender's share is full", () => {
    expect(inboxBusy("Lead", 10, 2)).toBeNull();
    expect(inboxBusy("Lead", 60, 0)).toMatchObject({ why: "inbox_full", waiting: 60, limit: 60 });
    expect(inboxBusy("Lead", 30, 20)).toMatchObject({ why: "sender_full", waiting: 20, limit: 20 });
    expect(inboxBusy("Lead", 30, 20)?.text).toMatch(/^busy: /);
  });

  it("shows needs you only when something real waits behind it", () => {
    const facts = { activity: "waiting-on-you", delegated: false, personWait: false, signIn: false, ask: () => undefined };
    expect(needsYouReal(facts)).toBe(false);
    expect(needsYouReal({ ...facts, ask: () => "Approve the push" })).toBe(true);
    expect(needsYouReal({ ...facts, activity: "idle", delegated: true })).toBe(true);
    expect(needsYouReal({ ...facts, activity: "idle", ask: () => "old card" })).toBe(false);
    expect(shownActivity("waiting-on-you", false, false)).toBe("idle");
    expect(shownActivity("waiting-on-you", true, false)).toBe("working");
    expect(shownActivity("waiting-on-you", false, true)).toBe("waiting-on-you");
    expect(shownActivity("working", false, false)).toBe("working");
  });

  it("clears a forwarded card once its source is handled, gone, or its request ended", () => {
    expect(proxyStatus("waiting", true)).toBe("waiting");
    expect(proxyStatus("waiting", false)).toBe("dismissed");
    expect(proxyStatus("answered", true)).toBe("answered");
    expect(proxyStatus(undefined, true)).toBe("dismissed");
  });
});

describe("an FYI between dogs", () => {
  const pip = { id: "pip", name: "Pip", color: "#123456" };
  it("is filed in the receiver's chat as a note that feeds its next turn without asking for a reply", () => {
    const held = heldFyi(pip, "the fields are limitsHit and restingUntil");
    expect(held).toEqual({ role: "bot", kind: "activity", from: { botId: "pip", name: "Pip", color: "#123456" },
      fyi: { text: "the fields are limitsHit and restingUntil" }, tool: { name: "FYI from Pip", ok: true } });
    const sent = sentFyi(pip, "Quill", "the fields are limitsHit and restingUntil");
    expect(sent.fyi).toEqual({ text: "the fields are limitsHit and restingUntil", to: "Quill" });
    const path = [{ id: "a", ...held }, { id: "b", ...sent }, { id: "c", ...held, fyi: { text: "old", read: 5 } }, { id: "d", role: "user", kind: "text" }];
    expect(unreadFyis(path).map((note) => note.id)).toEqual(["a"]);
    expect(withFyis(unreadFyis(path), (name, text) => `[${name}] ${text}`, "What's new?"))
      .toBe(`${FYI_PREAMBLE}\n- [Pip] the fields are limitsHit and restingUntil\n\nWhat's new?`);
    expect(withFyis([], (_name, text) => text, "What's new?")).toBe("What's new?");
  });

  it("counts only notes held since the receiver's last turn, and refuses past the limit", () => {
    const fyi = (from: string) => ({ role: "bot", kind: "activity", from: { botId: from }, fyi: { text: "x" } });
    const read = [fyi("pip"), { role: "bot", kind: "text", turnId: "turn" }];
    expect(fyiWaiting([...read, fyi("pip"), fyi("rook"), { ...fyi("pip"), fyi: { text: "x", to: "Q" } }], "pip")).toEqual({ waiting: 2, fromSender: 1 });
    const full = Array.from({ length: FYI_WAITING_LIMIT }, (_, i) => fyi(`dog-${i}`));
    expect(fyiBusy("Quill", full, "pip")?.why).toBe("inbox_full");
    const mine = Array.from({ length: Math.floor(FYI_WAITING_LIMIT / 3) }, () => fyi("pip"));
    expect(fyiBusy("Quill", mine, "pip")?.why).toBe("sender_full");
    expect(fyiBusy("Quill", read, "pip")).toBeNull();
  });
});
