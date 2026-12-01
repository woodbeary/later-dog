import { describe, expect, it } from "vitest";

import { createToolFences } from "./tool-fence.ts";

function deferred() {
  let resolve!: (value?: unknown) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

describe("tool fences while a turn's file snapshot is still being taken", () => {
  it("lets tools through at once on a chat with no snapshot in progress", async () => {
    const fences = createToolFences();
    expect(await fences.hold("chat", 1_000)).toBe(true);
    expect(fences.pending("chat")).toBe(false);
  });

  it("holds a tool until the snapshot lands, then lets it run", async () => {
    const fences = createToolFences();
    const snapshot = deferred();
    fences.raise("chat", "g1", snapshot.promise);
    expect(fences.pending("chat")).toBe(true);
    const held = fences.hold("chat", 5_000);
    let answered = false;
    void held.then(() => { answered = true; });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(answered).toBe(false);
    snapshot.resolve("hash");
    expect(await held).toBe(true);
    expect(fences.pending("chat")).toBe(false);
  });

  it("answers no after its wait so the engine can ask again, and never lets a tool run early", async () => {
    const fences = createToolFences();
    const snapshot = deferred();
    fences.raise("chat", "g1", snapshot.promise);
    expect(await fences.hold("chat", 30)).toBe(false);
    expect(await fences.hold("chat", 30)).toBe(false);
    snapshot.resolve(null);
    expect(await fences.hold("chat", 30)).toBe(true);
  });

  it("opens when the snapshot fails, because a failed snapshot only means no file list", async () => {
    const fences = createToolFences();
    const snapshot = deferred();
    fences.raise("chat", "g1", snapshot.promise);
    snapshot.reject(new Error("git timed out"));
    expect(await fences.hold("chat", 1_000)).toBe(true);
  });

  it("keeps a snapshot for its own turn only, never for a turn that already ended", async () => {
    const fences = createToolFences();
    const snapshot = deferred();
    fences.raise("chat", "g1", snapshot.promise);
    expect(fences.accepts("chat", "g1")).toBe(true);
    expect(fences.accepts("chat", "g0")).toBe(false);
    fences.close("chat", "g0");
    expect(fences.accepts("chat", "g1")).toBe(true);
    fences.close("chat");
    expect(fences.accepts("chat", "g1")).toBe(false);
    expect(fences.pending("chat")).toBe(true);
    expect(await fences.hold("chat", 20)).toBe(false);
    snapshot.resolve("hash");
    expect(await fences.hold("chat", 1_000)).toBe(true);
    expect(fences.pending("chat")).toBe(false);
  });

  it("lets a new turn's fence replace the last one", async () => {
    const fences = createToolFences();
    const first = deferred();
    const second = deferred();
    fences.raise("chat", "g1", first.promise);
    fences.raise("chat", "g2", second.promise);
    first.resolve("a");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fences.pending("chat")).toBe(true);
    expect(fences.accepts("chat", "g1")).toBe(false);
    expect(fences.accepts("chat", "g2")).toBe(true);
    second.resolve("b");
    expect(await fences.hold("chat", 1_000)).toBe(true);
  });
});
