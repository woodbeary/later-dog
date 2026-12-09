import { describe, expect, it, vi } from "vitest";
import type { WireMessage } from "../../shared/wire.ts";
import type { StoreChange } from "../store.ts";
import { warmLinkPreviews, withLinkPreviews } from "./link-preview-messages.ts";

const CAFE = { url: "https://bluebottlecoffee.com/cafes", title: "Blue Bottle cafes" };
const message = (fields: Partial<WireMessage>): WireMessage => ({ id: "m1", role: "bot", kind: "text", at: 1, ...fields });

function fakeStore() {
  const listeners: Array<(change: StoreChange) => void> = [];
  return {
    onChange(listener: (change: StoreChange) => void) { listeners.push(listener); return () => undefined; },
    emit(change: StoreChange) { for (const listener of listeners) listener(change); },
  };
}

describe("a reply carries what the home knows its links show", () => {
  const previews = { answers: (text: string) => text.includes("bluebottlecoffee.com") ? { [CAFE.url]: CAFE, "https://gone.example/": null } : undefined };

  it("adds the answers to a text row and leaves every other row as it was", () => {
    expect(withLinkPreviews(message({ text: `See ${CAFE.url}` }), previews).linkPreviews).toEqual({ [CAFE.url]: CAFE, "https://gone.example/": null });
    const plain = message({ text: "No links" });
    expect(withLinkPreviews(plain, previews)).toBe(plain);
    const card = message({ kind: "options", text: `See ${CAFE.url}` });
    expect(withLinkPreviews(card, previews)).toBe(card);
  });
});

describe("the home reads a reply's links as the reply lands", () => {
  it("reads the links of a dog's reply or another dog's message, never the person's own, and tells the apps what it learned", async () => {
    const store = fakeStore();
    const read = new Set<string>();
    const warm = vi.fn(async (text: string) => {
      const fresh = text.includes("new.example") && !read.has(text);
      read.add(text);
      return fresh;
    });
    const answers = vi.fn((text: string) => read.has(text) ? { [text]: { url: text, title: "Read" } } : undefined);
    const learned = vi.fn();
    warmLinkPreviews(store, { warm, answers }, learned);
    store.emit({ type: "message", threadId: "t1", message: message({ id: "reply", text: "https://new.example/a" }) });
    store.emit({ type: "message.patch", threadId: "t1", message: message({ id: "known", text: "https://known.example/a" }) });
    store.emit({ type: "message", threadId: "t1", message: message({ id: "peer", role: "user", peerAsk: { botId: "b2", name: "Otis" }, text: "https://new.example/b" }) });
    store.emit({ type: "message", threadId: "t1", message: message({ id: "mine", role: "user", text: "https://new.example/c" }) });
    store.emit({ type: "message", threadId: "t1", message: message({ id: "card", kind: "options", text: "https://new.example/d" }) });
    store.emit({ type: "thread", threadId: "t1", activeLeafId: "reply" });
    await vi.waitFor(() => expect(learned).toHaveBeenCalledTimes(2));
    expect(warm.mock.calls.map(([text]) => text)).toEqual(["https://new.example/a", "https://known.example/a", "https://new.example/b"]);
    expect(learned.mock.calls).toEqual([
      ["t1", "reply", { "https://new.example/a": { url: "https://new.example/a", title: "Read" } }],
      ["t1", "peer", { "https://new.example/b": { url: "https://new.example/b", title: "Read" } }],
    ]);
    store.emit({ type: "message.patch", threadId: "t1", message: message({ id: "reply", text: "https://new.example/a", reactions: [{ emoji: "👍", by: "you" }] }) });
    await vi.waitFor(() => expect(warm).toHaveBeenCalledTimes(4));
    await new Promise((done) => setTimeout(done, 0));
    expect(learned).toHaveBeenCalledTimes(2);
  });

  it("lets a failed read pass without telling anyone", async () => {
    const store = fakeStore();
    const learned = vi.fn();
    const warm = vi.fn(async () => { throw new Error("offline"); });
    warmLinkPreviews(store, { warm, answers: () => undefined }, learned);
    store.emit({ type: "message", threadId: "t1", message: message({ text: "https://new.example/a" }) });
    await vi.waitFor(() => expect(warm).toHaveBeenCalledTimes(1));
    await new Promise((done) => setTimeout(done, 0));
    expect(learned).not.toHaveBeenCalled();
  });
});
