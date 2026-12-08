import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const AREAS = ["scripts", "server", "electron", "deploy", "cloudflare", "harness", "evals"];
const HOME_IMAGE_SELF_CALL = "deploy/laterdog/home/runtime/archive-ownership.mjs";
const HAND_CHECKS = [
  /process\.argv\[1\][^\n]*(?:import\.meta|fileURLToPath|pathToFileURL)/,
  /(?:import\.meta|fileURLToPath|pathToFileURL)[^\n]*process\.argv\[1\]/,
  /process\.argv\[1\]\)*\s*[!=]==?\s*[A-Za-z_$]/,
  /[A-Za-z_$)\]]\s*[!=]==?\s*(?:[A-Za-z]+\()*process\.argv\[1\]/,
];

describe("import.meta.main", () => {
  const folder = mkdtempSync(join(tmpdir(), "entry-check-"));
  const script = join(folder, "script.mjs");
  writeFileSync(script, "export const main = import.meta.main;\nif (import.meta.main) process.stdout.write(\"ran\");\n");
  afterAll(() => rmSync(folder, { recursive: true, force: true }));
  const run = (file: string) => execFileSync(process.execPath, [file], { encoding: "utf8" });

  it("runs a module's entry code when it is started directly", () => {
    expect(run(script)).toBe("ran");
  });

  it("runs it when the module is started through a symlinked file or folder", () => {
    const viaFile = join(folder, "via.mjs");
    symlinkSync(script, viaFile);
    expect(run(viaFile)).toBe("ran");
    const viaFolder = join(folder, "linked-folder");
    symlinkSync(folder, viaFolder);
    expect(run(join(viaFolder, "script.mjs"))).toBe("ran");
  });

  it("skips it when another module imports the module", () => {
    const importer = join(folder, "importer.mjs");
    writeFileSync(importer, "import { main } from \"./script.mjs\";\nprocess.stdout.write(`imported main=${main}`);\n");
    expect(run(importer)).toBe("imported main=false");
  });
});

describe("scripts decide they were started directly in one way", () => {
  it("leaves no hand-written comparison of process.argv[1] with the module's own path", () => {
    const root = join(import.meta.dirname, "..");
    const files = execFileSync("git", ["ls-files", "--", ...AREAS], { cwd: root, encoding: "utf8" })
      .split("\n")
      .filter((file) => /\.(?:[cm]?[jt]s|tsx)$/.test(file) && !/\.(?:node-)?test\.[cm]?[jt]s$/.test(file) && file !== HOME_IMAGE_SELF_CALL);
    const found = files.flatMap((file) =>
      readFileSync(join(root, file), "utf8").split("\n").flatMap((line, index) => (HAND_CHECKS.some((check) => check.test(line)) ? [`${file}:${index + 1}`] : [])),
    );
    expect(found, "Use if (import.meta.main), which Node resolves through symlinks").toEqual([]);
  });
});
