import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { homeRuntimeBuild, RELEASE_FILE } from "./home-runtime-build.ts";

it("reports the loaded server bytes and identifies a pushed bundle", async () => {
  const root = await mkdtemp(join(tmpdir(), "laterdog-runtime-build-"));
  try {
    const bundlePrefix = "0123456789abcdef";
    for (const [folder, text] of [["dist-server", "image"], [join("laterdog-dev-server", bundlePrefix), "pushed"]]) {
      await mkdir(join(root, folder), { recursive: true });
      const entry = join(root, folder, "index.js");
      await writeFile(entry, text);
      const serverSha256 = createHash("sha256").update(text).digest("hex");
      expect(await homeRuntimeBuild(pathToFileURL(entry).href)).toEqual(text === "image" ? { serverSha256 } : { serverSha256, bundlePrefix });
    }
    for (const entry of ["index.ts", "index.js"]) expect(await homeRuntimeBuild(pathToFileURL(join(root, entry)).href)).toBeNull();
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("names the release a pushed bundle carries, and ignores one that does not say which commit it holds", async () => {
  const root = await mkdtemp(join(tmpdir(), "laterdog-runtime-release-"));
  try {
    const bundlePrefix = "fedcba9876543210";
    const folder = join(root, "laterdog-dev-server", bundlePrefix);
    await mkdir(folder, { recursive: true });
    const entry = join(folder, "index.js");
    await writeFile(entry, "pushed");
    const commit = "a".repeat(40);
    await writeFile(join(folder, RELEASE_FILE), JSON.stringify({ id: "rel-aaaaaaaaaaaa", label: "main aaaaaaaaa", commit }));
    expect((await homeRuntimeBuild(pathToFileURL(entry).href))?.release).toEqual({ id: "rel-aaaaaaaaaaaa", label: "main aaaaaaaaa", commit });
    await writeFile(join(folder, RELEASE_FILE), JSON.stringify({ label: "aaaaaaaaa+local", commit }));
    expect((await homeRuntimeBuild(pathToFileURL(entry).href))?.release).toEqual({ label: "aaaaaaaaa+local", commit });
    await writeFile(join(folder, RELEASE_FILE), JSON.stringify({ id: "rel-x", label: "x", commit: "short" }));
    expect(await homeRuntimeBuild(pathToFileURL(entry).href)).toEqual({ serverSha256: createHash("sha256").update("pushed").digest("hex"), bundlePrefix });
    expect((await homeRuntimeBuild(pathToFileURL(entry).href, join(folder, "window")))?.window).toBe("release");
    expect((await homeRuntimeBuild(pathToFileURL(entry).href, "/app/dist"))?.window).toBe("image");
    expect(await homeRuntimeBuild(pathToFileURL(entry).href, null)).not.toHaveProperty("window");
  } finally { await rm(root, { recursive: true, force: true }); }
});
