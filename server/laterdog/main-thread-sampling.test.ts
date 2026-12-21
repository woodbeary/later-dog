import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const HOME_SOURCES = ["..", "../../deploy/laterdog/home/runtime"].map((path) => fileURLToPath(new URL(path, import.meta.url)));

it("starts no CPU profiler anywhere in a Cloud home, where the sampler's signal restarts a call on a mounted folder for ever", () => {
  const sampling = HOME_SOURCES.flatMap((root) => readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter((file) => /\.(ts|mjs|js)$/.test(file) && !/\.test\./.test(file))
    .filter((file) => /["'](?:node:)?inspector(?:\/promises)?["']|--cpu-prof|--prof\b|Profiler\.start/.test(readFileSync(`${root}/${file}`, "utf8"))));
  expect(sampling).toEqual([]);
});
