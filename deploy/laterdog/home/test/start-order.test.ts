import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { mountsBesideRestore } from "../runtime/start-order.mjs";

describe("starting the work folder mounts beside the restore", () => {
  it("pins the chosen server's folder tool and mounts while the restore is still running", async () => {
    const steps: string[] = [];
    let restoreDone!: () => void;
    const restore = new Promise<void>((resolve) => { restoreDone = () => { steps.push("restore done"); resolve(); }; });
    let clock = 0;
    const early = mountsBesideRestore({
      code: Promise.resolve({ launcher: "/tmp/pushed/cloud-home-start.js", hash: "abc" }),
      compatible: async () => true,
      pin: async (launcher: string | null) => { steps.push(`pin ${launcher}`); },
      mount: async () => { steps.push("mount"); clock += 6_400; return { file: "/run/placement.json" }; },
      now: () => clock,
    });
    const mounted = await early.mounted;
    restoreDone();
    await restore;
    expect(steps).toEqual(["pin /tmp/pushed/cloud-home-start.js", "mount", "restore done"]);
    expect(mounted).toEqual({ folders: { file: "/run/placement.json" }, ms: 6_400 });
    expect((await early.chosen).pushed?.hash).toBe("abc");
  });

  it("keeps the image's server when the pushed one cannot serve this home, and holds a failed mount until it is awaited", async () => {
    const pinned: Array<string | null> = [];
    const early = mountsBesideRestore({
      code: Promise.resolve({ launcher: "/tmp/old/cloud-home-start.js" }),
      compatible: async () => false,
      pin: async (launcher: string | null) => { pinned.push(launcher); },
      mount: async () => { throw new Error("A working folder mount would hide existing contents: wip.patch"); },
    });
    expect(await early.chosen).toMatchObject({ pushed: null });
    await new Promise((resolve) => setTimeout(resolve, 10));
    await expect(early.mounted).rejects.toThrow("would hide existing contents");
    expect(pinned).toEqual([null]);
  });

  it("is started in run.mjs before the save list is read and the restore begins", () => {
    const run = readFileSync(join(import.meta.dirname, "..", "runtime", "run.mjs"), "utf8");
    const mounts = run.indexOf("mountsBesideRestore({");
    expect(mounts).toBeGreaterThan(0);
    expect(mounts).toBeLessThan(run.indexOf("restoreUntilDone("));
    expect(mounts).toBeLessThan(run.indexOf("startRestore({"));
    expect(run).not.toMatch(/await startWorkFolderMounts\(/);
  });
});
