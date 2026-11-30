import { describe, expect, it, vi } from "vitest";

import { ALL_CHATS, MEMORY_DOGS } from "./search-index-rows.ts";
import { PERSON_TARGET, SearchIndexWiring } from "./search-index-wiring.ts";
import type { SearchIndexClient } from "./search-index-feed.ts";

describe("starting to fill the search index", () => {
  it("finds every chat's dogs in one pass over the dogs instead of searching all dogs for each chat", async () => {
    const chats = Array.from({ length: 1_000 }, (_, index) => ({ chat: `chat-${String(index).padStart(4, "0")}` }));
    const owners = new Map(chats.map(({ chat }, index) => [chat, [`dog-${index % 7}`]] as const));
    const covered = new Map<string, readonly string[]>();
    const ownersOf = vi.fn((chat: string) => owners.get(chat) ?? []);
    const client = { feed: async () => {} } as unknown as SearchIndexClient;
    const wiring = new SearchIndexWiring({
      client,
      outbox: { put: () => {}, all: () => [], remove: () => {}, clear: () => {} },
      read: async (reads) => reads.map((read) => read === ALL_CHATS ? chats : read === MEMORY_DOGS ? [] : []),
      coverage: { read: () => [], add: (chat, targets) => { covered.set(chat, targets); }, drop: () => {}, clear: () => {} },
      ownersOf,
      ownersByChat: () => owners,
      log: () => {},
      pageGapMs: 0,
      feedDelayMs: 1,
    });
    wiring.setMode("remote");
    await vi.waitFor(() => expect(covered.size).toBe(1_000), { timeout: 20_000 });
    wiring.stop();
    expect(ownersOf).not.toHaveBeenCalled();
    expect(covered.get("chat-0003")).toEqual([PERSON_TARGET, "dog-3"]);
  });
});
