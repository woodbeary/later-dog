import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { expect, it } from "vitest";
import { cargo } from "./restore-engine-setup.ts";

const CRATE = join(import.meta.dirname, "..", "..", "work-folder-tool");

it.skipIf(process.platform !== "linux")("the computer's native folder tool builds and passes its own tests", () => {
  const run = spawnSync(cargo(), ["test", "--locked", "--quiet"], { cwd: CRATE, encoding: "utf8", timeout: 15 * 60_000 });
  expect(run.status, `${run.stdout}\n${run.stderr}`.slice(-4000)).toBe(0);
  expect(run.stdout).toMatch(/test result: ok/);
}, 16 * 60_000);
