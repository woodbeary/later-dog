import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "vitest";
import { FOLDER_TOOL_TEST_BIN } from "../testing/folder-tool-native.ts";

const crate = fileURLToPath(new URL("../../deploy/laterdog/work-folder-tool", import.meta.url));

function nativeBinary(): string | undefined {
  if (process.env[FOLDER_TOOL_TEST_BIN]) return process.env[FOLDER_TOOL_TEST_BIN];
  if (process.platform !== "linux") return undefined;
  try {
    execFileSync("cargo", ["build", "--release", "--quiet"], { cwd: crate, stdio: "ignore", timeout: 15 * 60_000 });
  } catch {
    return undefined;
  }
  const built = join(crate, "target", "release", "laterdog-folder");
  return existsSync(built) ? built : undefined;
}

const binary = nativeBinary();
if (binary) {
  process.env[FOLDER_TOOL_TEST_BIN] = binary;
  await import("./engine-folder-sync.test.ts");
} else {
  describe("assigned working folders through the native folder tool", () => {
    it.skip("needs Linux with cargo, or LATERDOG_FOLDER_TOOL_TEST_BIN naming a built folder tool", () => {});
  });
}
