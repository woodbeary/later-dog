import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { resolveAntigravityRuntime, retryOnWindowsFileLock, transientWindowsFileError, waitForSavedTools } from "./antigravity-runtime.ts";
import { resolveAntigravityReleaseAsset } from "./antigravity-release.ts";

const withCode = (code: string) => Object.assign(new Error(code), { code });

describe("installing the Antigravity runtime on Windows", () => {
  it("knows the refusals Windows gives for a file something still holds open", () => {
    for (const code of ["EPERM", "EBUSY", "EACCES", "ENOTEMPTY"]) expect(transientWindowsFileError(withCode(code)), code).toBe(true);
    expect(transientWindowsFileError(withCode("ENOENT"))).toBe(false);
    expect(transientWindowsFileError(new Error("plain"))).toBe(false);
    expect(transientWindowsFileError(null)).toBe(false);
  });

  it("retries a rename that Windows refuses while the runtime is still exiting, with growing delays", async () => {
    const delays: number[] = [];
    let calls = 0;
    const result = await retryOnWindowsFileLock(
      async () => {
        calls += 1;
        if (calls < 3) throw withCode("EPERM");
        return "renamed";
      },
      { sleep: async (ms) => { delays.push(ms); } },
    );
    expect(result).toBe("renamed");
    expect(calls).toBe(3);
    expect(delays).toEqual([250, 500]);
  });

  it("gives up after the attempts with the original error, and never retries other errors", async () => {
    let calls = 0;
    await expect(retryOnWindowsFileLock(async () => {
      calls += 1;
      throw withCode("EBUSY");
    }, { attempts: 4, sleep: async () => {} })).rejects.toMatchObject({ code: "EBUSY" });
    expect(calls).toBe(4);

    calls = 0;
    await expect(retryOnWindowsFileLock(async () => {
      calls += 1;
      throw withCode("ENOENT");
    }, { sleep: async () => {} })).rejects.toMatchObject({ code: "ENOENT" });
    expect(calls).toBe(1);
  });

  it("caps the delay at two seconds so a long lock does not turn into a long wait per attempt", async () => {
    const delays: number[] = [];
    await expect(retryOnWindowsFileLock(async () => {
      throw withCode("EPERM");
    }, { attempts: 8, sleep: async (ms) => { delays.push(ms); } })).rejects.toMatchObject({ code: "EPERM" });
    expect(delays).toEqual([250, 500, 1000, 2000, 2000, 2000, 2000]);
  });

});

describe("a home whose saved runtime comes back after it serves", () => {
  it.runIf(resolveAntigravityReleaseAsset() !== null)("waits for the saved runtime to come back before deciding it is not installed", async () => {
    const base = mkdtempSync(join(tmpdir(), "laterdog-saved-tools-"));
    const steps: string[] = [];
    waitForSavedTools(async () => {
      steps.push("asked for the saved runtime");
      await new Promise((resolve) => setTimeout(resolve, 30));
      steps.push("saved runtime back");
    });
    try {
      await expect(resolveAntigravityRuntime(undefined, { PATH: "" }, base)).rejects.toThrow("not installed");
      steps.push("checked the install");
      expect(steps).toEqual(["asked for the saved runtime", "saved runtime back", "checked the install"]);
    } finally {
      waitForSavedTools(null);
      rmSync(base, { recursive: true, force: true });
    }
  });
});
