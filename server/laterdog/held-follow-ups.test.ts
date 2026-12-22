import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { saveHeldFollowUps, takeHeldFollowUps, type HeldFollowUps } from "./held-follow-ups.ts";

const file = () => join(mkdtempSync(join(tmpdir(), "held-follow-ups-")), "held-follow-ups.json");
const nothing: HeldFollowUps = { connector: [], secret: [], takeover: [] };
const held: HeldFollowUps = {
  connector: [{ botId: "dog", threadId: "t1", resumeKey: "k1", labels: ["Calendar"] }],
  secret: [{ botId: "dog", threadId: "t1", messageId: "m1", label: "Stripe key", outcome: "provided", vaultName: "STRIPE_SECRET_KEY" }],
  takeover: [{ botId: "dog", threadId: "t2", messageId: "m2", prompt: "the person handed the screen back" }],
};

describe("follow-ups waiting across a planned restart", () => {
  it("are handed back once", () => {
    const path = file();
    saveHeldFollowUps(path, held);
    expect(takeHeldFollowUps(path)).toEqual(held);
    expect(existsSync(path)).toBe(false);
    expect(takeHeldFollowUps(path)).toEqual(nothing);
  });

  it("leave no file when nothing is waiting", () => {
    const path = file();
    saveHeldFollowUps(path, held);
    saveHeldFollowUps(path, nothing);
    expect(existsSync(path)).toBe(false);
  });

  it("keep only the fields a follow-up needs", () => {
    const path = file();
    saveHeldFollowUps(path, { ...nothing, secret: [{ ...held.secret[0]!, value: "sk_live_never" } as never] });
    expect(takeHeldFollowUps(path).secret).toEqual(held.secret);
  });

  it("are dropped when the home was away too long or the file cannot be read", () => {
    const path = file();
    saveHeldFollowUps(path, held, 1_000);
    expect(takeHeldFollowUps(path, 1_000 + 6 * 60 * 60_000 + 1)).toEqual(nothing);
    writeFileSync(path, "{ not json");
    expect(takeHeldFollowUps(path)).toEqual(nothing);
    expect(existsSync(path)).toBe(false);
  });
});
