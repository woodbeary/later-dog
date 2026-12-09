import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readCliVersion } from "./cli-version.ts";
import { forgetPrintedVersions } from "./engine-file-version.ts";

const dirs: string[] = [];
afterEach(() => {
  forgetPrintedVersions();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function engine(version: string): { file: string; runs: () => number; replace: (next: string) => void } {
  const dir = mkdtempSync(join(tmpdir(), "engine-file-version-"));
  dirs.push(dir);
  const file = join(dir, "engine");
  const count = join(dir, "runs");
  writeFileSync(count, "");
  const write = (printed: string) => {
    writeFileSync(file, `#!/bin/sh\necho run >> "${count}"\necho ${printed}\n`);
    chmodSync(file, 0o755);
  };
  write(version);
  return { file, runs: () => readFileSync(count, "utf8").split("\n").filter(Boolean).length, replace: write };
}

describe("an engine's version comes from its file, not a new process on every check", () => {
  it("starts the engine once for any number of checks while its file and the account's environment are unchanged", async () => {
    const one = engine("2.1.301");
    for (let check = 0; check < 5; check += 1) {
      await expect(readCliVersion(one.file, { ...process.env, HOME: "/home-a" })).resolves.toEqual({ version: "2.1.301" });
    }
    expect(one.runs()).toBe(1);
    await expect(readCliVersion(one.file, { ...process.env, HOME: "/home-b" })).resolves.toEqual({ version: "2.1.301" });
    expect(one.runs()).toBe(2);
  });

  it("starts the engine once for checks made at the same moment", async () => {
    const one = engine("0.9.0");
    const reads = await Promise.all(Array.from({ length: 4 }, () => readCliVersion(one.file, process.env)));
    expect(reads).toEqual(Array.from({ length: 4 }, () => ({ version: "0.9.0" })));
    expect(one.runs()).toBe(1);
  });

  it("asks again once the engine's file is replaced by an update", async () => {
    const one = engine("1.0.0");
    await expect(readCliVersion(one.file, process.env)).resolves.toEqual({ version: "1.0.0" });
    one.replace("1.0.10");
    await expect(readCliVersion(one.file, process.env)).resolves.toEqual({ version: "1.0.10" });
    expect(one.runs()).toBe(2);
  });

  it("keeps no answer from an engine that failed, so the next check runs it again", async () => {
    const dir = mkdtempSync(join(tmpdir(), "engine-file-version-"));
    dirs.push(dir);
    const file = join(dir, "engine");
    const count = join(dir, "runs");
    writeFileSync(count, "");
    writeFileSync(file, `#!/bin/sh\necho run >> "${count}"\nexit 1\n`);
    chmodSync(file, 0o755);
    await expect(readCliVersion(file, process.env)).resolves.toEqual({ failed: true });
    await expect(readCliVersion(file, process.env)).resolves.toEqual({ failed: true });
    expect(readFileSync(count, "utf8").split("\n").filter(Boolean)).toHaveLength(2);
  });
});
