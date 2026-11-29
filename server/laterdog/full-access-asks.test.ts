import { describe, expect, it } from "vitest";
import { questionWaitMs, SETTING_UP_MS } from "./full-access-asks.ts";

const now = 1_800_000_000_000;
const asker = { createdAt: now - 2 * SETTING_UP_MS, threadId: "main" };
const base = { fullAccess: true, asker, threadId: "task", personStarted: true, now, waitMs: 180_000 };

describe("how long a question waits", () => {
  it("does not wait at all on Full access", () => {
    expect(questionWaitMs(base)).toBe(0);
    expect(questionWaitMs({ ...base, threadId: "main" })).toBe(0);
    expect(questionWaitMs({ ...base, personStarted: false, asker: { ...asker, createdAt: now } , threadId: "main" })).toBe(0);
  });

  it("waits the usual time off Full access", () => {
    expect(questionWaitMs({ ...base, fullAccess: false })).toBe(180_000);
  });

  it("waits while the person sets up a brand-new dog in its own chat", () => {
    expect(questionWaitMs({ ...base, threadId: "main", asker: { ...asker, createdAt: now - 60_000 } })).toBe(180_000);
    expect(questionWaitMs({ ...base, threadId: "task", asker: { ...asker, createdAt: now - 60_000 } })).toBe(0);
  });
});
