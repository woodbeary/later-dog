import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

type Manifest = { dependencies?: Record<string, string>; devDependencies?: Record<string, string> } & Record<string, unknown>;

const manifest: Manifest = JSON.parse(readFileSync("package.json", "utf8"));
const notSource = /^(?:third_party|docs)\/|\.(?:png|webp|jpe?g|svg|icns|ico|woff2?|gif|mp4|wasm)$|^(?:package\.json|pnpm-lock\.yaml)$/;
const source = execFileSync("git", ["ls-files"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
  .split("\n")
  .filter((file) => file && !notSource.test(file))
  .map((file) => readFileSync(file, "utf8"))
  .join("\n");
const ownSettings = JSON.stringify({ ...manifest, dependencies: undefined, devDependencies: undefined });
const literal = (words: string) => words.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function packageIsUsed(name: string, code: string, settings: string): boolean {
  const imported = name.startsWith("@types/") ? name.slice("@types/".length).replace("__", "/") : name;
  if (imported === "node") return true;
  if (new RegExp(`["'\`]@?${literal(imported)}["'\`/]`).test(code)) return true;
  return new RegExp(`(?:^|[\\s"'/])${literal(name.split("/").at(-1) ?? name)}(?:[\\s"]|$)`).test(settings);
}

describe("every listed package is one the code uses", () => {
  it("has no package that nothing imports and no script runs", () => {
    const listed = [...Object.keys(manifest.dependencies ?? {}), ...Object.keys(manifest.devDependencies ?? {})];
    expect(listed.filter((name) => !packageIsUsed(name, source, ownSettings)), "Remove the package, or use it, in the same change.").toEqual([]);
  });

  it("tells a used package from an unused one", () => {
    const code = `import { z } from "zod";\nimport pad from 'left-pad/index.js';`;
    const settings = JSON.stringify({ scripts: { lint: "eslint ." } });
    expect(["zod", "left-pad", "@types/left-pad", "eslint", "@types/node"].filter((name) => !packageIsUsed(name, code, settings))).toEqual([]);
    expect(["qrcode.react", "@radix-ui/react-icons", "@types/qrcode"].filter((name) => packageIsUsed(name, code, settings))).toEqual([]);
  });
});
