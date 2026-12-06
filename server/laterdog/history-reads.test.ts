import { describe, expect, it } from "vitest";
import { HistoryReads, firstDifference, type HistoryChatRows, type HistoryReadsOptions } from "./history-reads.ts";

const chat = (...ids: string[]): HistoryChatRows => ({ rows: ids.map((id) => ({ id, json: JSON.stringify({ id, text: `say ${id}` }) })), leaf: ids.at(-1) ?? null });

function reads(over: Partial<HistoryReadsOptions> & { local?: HistoryChatRows; remote?: HistoryChatRows } = {}) {
  const installed = new Map<string, HistoryChatRows>();
  const reconciled: string[] = [];
  const reader = new HistoryReads({
    objectChat: async () => over.remote ?? chat("a", "b"),
    localChat: () => over.local ?? chat("a", "b"),
    pending: () => false,
    settle: async () => {},
    cached: (threadId) => installed.has(threadId),
    install: (threadId, rows) => { installed.set(threadId, rows); },
    reconcile: (threadId) => { reconciled.push(threadId); },
    budgetMs: 200,
    ...over,
  });
  return { reader, installed, reconciled };
}

describe("history reads from chat objects", () => {
  it("serves nothing from the object while the flag is local", async () => {
    const { reader, installed } = reads();
    expect(await reader.read("t1")).toBe("local");
    expect(installed.size).toBe(0);
  });

  it("serves a chat from its object when every message matches the local copy", async () => {
    const { reader, installed } = reads();
    reader.setMode("compare");
    expect(await reader.read("t1")).toBe("object");
    expect(installed.get("t1")?.rows.map((row) => row.id)).toEqual(["a", "b"]);
    expect(reader.state()).toMatchObject({ reads: 1, matched: 1, mismatched: 0, fromObject: 1 });
  });

  it("serves the local copy and copies the chat again when one message differs", async () => {
    const remote = chat("a", "b");
    const changed: HistoryChatRows = { rows: [remote.rows[0]!, { id: "b", json: "{\"id\":\"b\",\"text\":\"other\"}" }], leaf: "b" };
    const { reader, installed, reconciled } = reads({ remote: changed });
    reader.setMode("compare");
    expect(await reader.read("t1")).toBe("mismatch");
    expect(installed.size).toBe(0);
    expect(reconciled).toEqual(["t1"]);
    expect(reader.state().lastMismatch?.detail).toBe("message b differs");
  });

  it("reads again before calling it a difference, so a message written during the read is not counted", async () => {
    let objectReads = 0;
    const { reader, installed, reconciled } = reads({ objectChat: async () => (objectReads += 1) === 1 ? chat("a") : chat("a", "b") });
    reader.setMode("compare");
    expect(await reader.read("t1")).toBe("object");
    expect(reconciled).toEqual([]);
    expect(installed.get("t1")?.rows).toHaveLength(2);
    expect(reader.state()).toMatchObject({ matched: 1, mismatched: 0 });
  });

  it("counts a chat that is being written to while it is read as still on its way, not as a difference", async () => {
    let localReads = 0;
    const { reader, reconciled } = reads({
      localChat: () => (localReads += 1) === 1 ? chat("a", "b") : chat("a", "b", "c"),
      pending: () => localReads >= 2,
      objectChat: async () => chat("a"),
    });
    reader.setMode("compare");
    expect(await reader.read("t1")).toBe("pending");
    expect(reconciled).toEqual([]);
    expect(reader.state().mismatched).toBe(0);
  });

  it("keeps serving the local copy of a chat holding a message too large for its chat object", async () => {
    const { reader, installed, reconciled } = reads({ localChat: () => ({ ...chat("a", "b"), unsendable: 1 }) });
    reader.setMode("compare");
    expect(await reader.read("t1")).toBe("kept");
    expect(installed.size).toBe(0);
    expect(reconciled).toEqual([]);
    expect(reader.state().kept).toBe(1);
  });

  it("finds missing, extra, reordered messages and a different branch end", () => {
    expect(firstDifference(chat("a", "b", "c"), chat("a", "b"))).toBe("object is missing 1 message(s) from c");
    expect(firstDifference(chat("a"), chat("a", "b"))).toBe("object has 1 more message(s) from b");
    expect(firstDifference(chat("a", "b"), chat("b", "a"))).toBe("message 1 is a here and b in the object");
    expect(firstDifference(chat("a", "b"), { ...chat("a", "b"), leaf: "a" })).toBe("active branch ends at b here and a in the object");
    expect(firstDifference(chat("a", "b"), chat("a", "b"))).toBeNull();
  });

  it("falls back to the local copy when the object does not answer in time", async () => {
    const { reader, installed } = reads({ objectChat: () => new Promise(() => {}) });
    reader.setMode("compare");
    expect(await reader.read("t1")).toBe("fallback");
    expect(installed.size).toBe(0);
    expect(reader.state().fallbacks).toBe(1);
  });

  it("waits only briefly for a slow chat object once the home's own copy is ready, and serves that copy", async () => {
    const { reader, installed } = reads({ objectChat: () => new Promise(() => {}), localReady: () => true, budgetMs: 5_000, localReadyBudgetMs: 20 });
    reader.setMode("object");
    const began = Date.now();
    expect(await reader.read("t1")).toBe("fallback");
    expect(Date.now() - began).toBeLessThan(1_000);
    expect(installed.size).toBe(0);
    expect(reader.state().lastError).toBe("chat object took over 20 ms");
  });

  it("waits the full budget for the chat object while the home's own copy is still coming back", async () => {
    const slowObject = async () => { await new Promise((resolve) => setTimeout(resolve, 60)); return chat("a", "b"); };
    const { reader, installed } = reads({ objectChat: slowObject, localReady: () => false, budgetMs: 5_000, localReadyBudgetMs: 20 });
    reader.setMode("object");
    expect(await reader.read("t1")).toBe("object");
    expect(installed.get("t1")?.rows).toHaveLength(2);
  });

  it("still counts a chat object that answers after the brief wait in the read times", async () => {
    const slowObject = async () => { await new Promise((resolve) => setTimeout(resolve, 60)); return chat("a", "b"); };
    const { reader, installed } = reads({ objectChat: slowObject, localReady: () => true, localReadyBudgetMs: 10 });
    reader.setMode("object");
    expect(await reader.read("t1")).toBe("fallback");
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(installed.size).toBe(0);
    expect(reader.state().objectMs.samples).toBe(1);
    expect(reader.state().objectMs.max).toBeGreaterThanOrEqual(50);
  });

  it("falls back to the local copy when reading the chat object throws straight away", async () => {
    const { reader, installed } = reads({ objectChat: () => { throw new Error("no object store"); }, localReady: () => true });
    reader.setMode("object");
    expect(await reader.read("t1")).toBe("fallback");
    expect(installed.size).toBe(0);
    expect(reader.state().lastError).toBe("no object store");
  });

  it("does not compare a chat whose newest writes are still on their way to the object", async () => {
    const { reader, reconciled } = reads({ pending: () => true, remote: chat("a") });
    reader.setMode("compare");
    expect(await reader.read("t1")).toBe("pending");
    expect(reconciled).toEqual([]);
  });

  it("in object mode reads the object without touching the local copy", async () => {
    let localReads = 0;
    const { reader, installed } = reads({ localChat: () => { localReads += 1; return chat("x"); } });
    reader.setMode("object");
    expect(await reader.read("t1")).toBe("object");
    expect(localReads).toBe(0);
    expect(installed.get("t1")?.rows).toHaveLength(2);
  });

  it("keeps a chat already in memory instead of replacing it", async () => {
    const { reader, installed } = reads({ cached: () => true });
    reader.setMode("compare");
    expect(await reader.read("t1")).toBe("object");
    expect(installed.size).toBe(0);
  });

  it("shares one object read between callers asking for the same chat at once", async () => {
    let calls = 0;
    const { reader } = reads({ objectChat: async () => { calls += 1; await new Promise((resolve) => setTimeout(resolve, 10)); return chat("a", "b"); } });
    reader.setMode("compare");
    await Promise.all([reader.read("t1"), reader.read("t1"), reader.read("t1")]);
    expect(calls).toBe(1);
  });
});
