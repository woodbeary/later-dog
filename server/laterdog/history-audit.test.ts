import { describe, expect, it } from "vitest";

import { HistoryAudit } from "./history-audit.ts";
import type { HistoryChatRows } from "./history-reads.ts";

const row = (id: string, text = id) => ({ id, json: JSON.stringify({ id, text }) });

function audit(local: Record<string, HistoryChatRows>, remote: Record<string, HistoryChatRows>, pending = new Set<string>()) {
  return new HistoryAudit({
    chats: () => Object.keys(local),
    objectChat: async (threadId) => remote[threadId]!,
    localChat: async (threadId) => local[threadId]!,
    pending: (threadId) => pending.has(threadId),
    settle: async () => {},
    ready: async () => {},
    sampleSize: 2,
  });
}

describe("comparing the home's copy with the chat objects message by message", () => {
  it("counts every message of every chat and names the chat that differs and how", async () => {
    const local = {
      same: { rows: [row("a"), row("b")], leaf: "b" },
      edited: { rows: [row("c"), row("d", "changed here")], leaf: "d" },
      short: { rows: [row("e")], leaf: "e" },
    };
    const remote = {
      same: { rows: [row("a"), row("b")], leaf: "b" },
      edited: { rows: [row("c"), row("d")], leaf: "d" },
      short: { rows: [row("e"), row("f")], leaf: "f" },
    };
    const pass = await audit(local, remote).full();
    expect(pass).toMatchObject({ kind: "full", chats: 3, checked: 3, messages: 5, same: 1, differed: 2, skipped: 0, failures: 0 });
    expect(pass.differences).toEqual([
      { threadId: "edited", detail: "message d differs" },
      { threadId: "short", detail: "object has 1 more message(s) from f" },
    ]);
  });

  it("leaves out chats still sending to their objects and too-big messages the objects never take", async () => {
    const big = { id: "huge", json: JSON.stringify({ text: "x".repeat(1_900_000) }) };
    const local = { busy: { rows: [row("a")], leaf: "a" }, big: { rows: [row("b"), big], leaf: "b" } };
    const remote = { busy: { rows: [], leaf: null }, big: { rows: [row("b")], leaf: "b" } };
    const pass = await audit(local, remote, new Set(["busy"])).full();
    expect(pass).toMatchObject({ checked: 1, same: 1, skipped: 1, differed: 0 });
  });

  it("samples a few chats at a time and goes round all of them", async () => {
    const chats = Object.fromEntries(["a", "b", "c"].map((id) => [id, { rows: [row(id)], leaf: id }]));
    const checker = audit(chats, chats);
    expect((await checker.sample()).chats).toBe(2);
    expect((await checker.sample()).chats).toBe(2);
    expect(checker.state()).toMatchObject({ passes: 2, chatsChecked: 4, messagesCompared: 4, differed: 0 });
  });
});
