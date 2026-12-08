import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { startedDirectly } from "./started-directly.ts";

const AREAS = ["scripts", "server", "electron", "deploy", "cloudflare", "harness", "evals"];
const HOME_IMAGE_SELF_CALL = "deploy/laterdog/home/runtime/archive-ownership.mjs";
const HAND_CHECKS = [
  /process\.argv\[1\][^\n]*(?:import\.meta|fileURLToPath|pathToFileURL)/,
  /(?:import\.meta|fileURLToPath|pathToFileURL)[^\n]*process\.argv\[1\]/,
  /process\.argv\[1\]\)*\s*[!=]==?\s*[A-Za-z_$]/,
  /[A-Za-z_$)\]]\s*[!=]==?\s*(?:[A-Za-z]+\()*process\.argv\[1\]/,
];

describe("startedDirectly", () => {
  const folder = mkdtempSync(join(tmpdir(), "started-directly-"));
  const script = join(folder, "script.mjs");
  const other = join(folder, "other.mjs");
  const linked = join(folder, "linked.mjs");
  writeFileSync(script, "");
  writeFileSync(other, "");
  symlinkSync(script, linked);
  const url = pathToFileURL(script).href;
  afterAll(() => rmSync(folder, { recursive: true, force: true }));

  it("is true when the entry is the module's own path", () => {
    expect(startedDirectly(url, script)).toBe(true);
  });

  it("is true when the entry reaches the module through a symlink", () => {
    expect(startedDirectly(url, linked)).toBe(true);
    expect(startedDirectly(pathToFileURL(linked).href, script)).toBe(true);
  });

  it("is false for a different file", () => {
    expect(startedDirectly(url, other)).toBe(false);
  });

  it("is false without an entry, or when either path is gone", () => {
    expect(startedDirectly(url, undefined)).toBe(false);
    expect(startedDirectly(url, "")).toBe(false);
    expect(startedDirectly(url, join(folder, "missing.mjs"))).toBe(false);
    expect(startedDirectly(pathToFileURL(join(folder, "missing.mjs")).href, script)).toBe(false);
  });

  it("runs the entry code of a module started through a symlinked folder", () => {
    const runner = join(folder, "runner.mjs");
    writeFileSync(runner, `import { startedDirectly } from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, "started-directly.ts")).href)};\nprocess.stdout.write(String(startedDirectly(import.meta.url)));\n`);
    const via = join(folder, "via.mjs");
    symlinkSync(runner, via);
    expect(execFileSync(process.execPath, [via], { encoding: "utf8" })).toBe("true");
  });
});

describe("scripts decide they were started directly in one place", () => {
  it("leaves no hand-written comparison of process.argv[1] with the module's own path", () => {
    const root = join(import.meta.dirname, "..");
    const files = execFileSync("git", ["ls-files", "--", ...AREAS], { cwd: root, encoding: "utf8" })
      .split("\n")
      .filter((file) => /\.(?:[cm]?[jt]s|tsx)$/.test(file) && !/\.(?:node-)?test\.[cm]?[jt]s$/.test(file) && file !== HOME_IMAGE_SELF_CALL);
    const found = files.flatMap((file) =>
      readFileSync(join(root, file), "utf8").split("\n").flatMap((line, index) => (HAND_CHECKS.some((check) => check.test(line)) ? [`${file}:${index + 1}`] : [])),
    );
    expect(found, "Use startedDirectly(import.meta.url) from server/started-directly.ts").toEqual([]);
  });
});
