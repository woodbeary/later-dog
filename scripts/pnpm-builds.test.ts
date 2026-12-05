import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "..");
const BUILT = ["esbuild", "workerd"];
const STANDALONE = ["deploy/laterdog/home", "deploy/laterdog/cloudflare", "deploy/laterdog/computers"];

describe("packages installed on their own let their build scripts run", () => {
  it.each(STANDALONE)("allows esbuild and workerd in %s, which installs on its own and never reads the workspace file", (folder) => {
    const manifest = JSON.parse(readFileSync(join(ROOT, folder, "package.json"), "utf8")) as { pnpm?: { onlyBuiltDependencies?: string[] } };
    expect(manifest.pnpm?.onlyBuiltDependencies).toEqual(BUILT);
  });
});
