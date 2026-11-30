import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { failedPushedCode, rememberFailedPushedCode, serverRecovery } from "../runtime/server-recovery.mjs";

const IMAGE = "/app/dist-server/cloud-home-start.js";
const pushed = (hash: string) => `/tmp/laterdog-dev-server/${hash.slice(0, 16)}/cloud-home-start.js`;

describe("a home whose server stops on its own", () => {
  it("starts the same server again in place when it had been answering, instead of restarting the whole home", () => {
    let clock = 0;
    const recovery = serverRecovery({ image: IMAGE, now: () => clock });
    recovery.answered(pushed("a".repeat(64)), "a".repeat(64));
    const plan = recovery.after({ stopping: false, code: 75, signal: null, launcher: pushed("a".repeat(64)), hash: "a".repeat(64), answered: true });
    expect(plan).toMatchObject({ action: "restart", launcher: pushed("a".repeat(64)), failedHash: null });
    expect(plan.line).toContain("instead of restarting the whole home");
  });

  it("goes back to the server that answered before when a switched-to bundle stops before it first answers, and never starts that bundle again", () => {
    const recovery = serverRecovery({ image: IMAGE });
    recovery.answered(pushed("a".repeat(64)), "a".repeat(64));
    const plan = recovery.after({ stopping: false, code: 1, signal: null, launcher: pushed("b".repeat(64)), hash: "b".repeat(64), answered: false });
    expect(plan).toMatchObject({ action: "restart", launcher: pushed("a".repeat(64)), hash: "a".repeat(64), failedHash: "b".repeat(64) });
    expect(recovery.refuses("b".repeat(64))).toBe(true);
    expect(recovery.refuses("a".repeat(64))).toBe(false);
  });

  it("uses the image's server when nothing answered before, stops the home when it is asked to stop, and gives up after three stops in ten minutes", () => {
    let clock = 0;
    const recovery = serverRecovery({ image: IMAGE, now: () => clock });
    expect(recovery.after({ stopping: false, code: 1, signal: null, launcher: pushed("c".repeat(64)), hash: "c".repeat(64), answered: false })).toMatchObject({ action: "restart", launcher: IMAGE, hash: null });
    expect(recovery.after({ stopping: true, code: 0, signal: null, launcher: IMAGE, answered: true })).toEqual({ action: "stop" });
    clock += 60_000;
    expect(recovery.after({ stopping: false, code: 1, signal: null, launcher: IMAGE, answered: true }).action).toBe("restart");
    clock += 60_000;
    expect(recovery.after({ stopping: false, code: 1, signal: null, launcher: IMAGE, answered: true }).action).toBe("restart");
    clock += 60_000;
    expect(recovery.after({ stopping: false, code: 1, signal: null, launcher: IMAGE, answered: true })).toMatchObject({ action: "stop" });
    clock += 11 * 60_000;
    expect(recovery.after({ stopping: false, code: 1, signal: null, launcher: IMAGE, answered: true }).action).toBe("restart");
  });

  it("remembers a bundle that never answered across restarts of the home", async () => {
    const dir = mkdtempSync(join(tmpdir(), "laterdog-recovery-"));
    try {
      expect(await failedPushedCode(dir)).toEqual([]);
      await rememberFailedPushedCode(dir, "d".repeat(64));
      await rememberFailedPushedCode(dir, "d".repeat(64));
      expect(await failedPushedCode(dir)).toEqual(["d".repeat(64)]);
      expect(serverRecovery({ image: IMAGE, failed: await failedPushedCode(dir) }).refuses("d".repeat(64))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
