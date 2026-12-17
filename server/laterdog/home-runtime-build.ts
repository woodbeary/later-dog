import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { windowFrom, type WindowFrom } from "./pushed-window.ts";

export const RELEASE_FILE = "release.json";

export interface BundleRelease {
  id?: string;
  label: string;
  commit: string;
}

export interface HomeRuntimeBuild {
  serverSha256: string;
  bundlePrefix?: string;
  release?: BundleRelease;
  window?: WindowFrom;
}

export function bundleRelease(value: unknown): BundleRelease | null {
  if (!value || typeof value !== "object") return null;
  const { id, label, commit } = value as Record<string, unknown>;
  if (typeof label !== "string" || typeof commit !== "string" || !/^[0-9a-f]{40}$/.test(commit)) return null;
  if (id !== undefined && (typeof id !== "string" || !/^rel-[0-9a-f]{7,40}$/.test(id))) return null;
  return { ...(id ? { id } : {}), label, commit };
}

async function releaseBeside(entry: string): Promise<BundleRelease | null> {
  try {
    return bundleRelease(JSON.parse(await readFile(join(dirname(entry), RELEASE_FILE), "utf8")));
  } catch {
    return null;
  }
}

export async function homeRuntimeBuild(moduleUrl: string, staticDir?: string | null): Promise<HomeRuntimeBuild | null> {
  const path = fileURLToPath(moduleUrl);
  if (basename(path) !== "index.js") return null;
  const hash = createHash("sha256");
  try {
    for await (const chunk of createReadStream(path)) hash.update(chunk);
  } catch { return null; }
  const parent = dirname(path);
  const prefix = basename(parent);
  const bundle = basename(dirname(parent)) === "laterdog-dev-server" && /^[a-f0-9]{16}$/.test(prefix);
  const release = bundle ? await releaseBeside(path) : null;
  const window = windowFrom(parent, staticDir);
  return { serverSha256: hash.digest("hex"), ...(bundle ? { bundlePrefix: prefix } : {}), ...(release ? { release } : {}), ...(window ? { window } : {}) };
}
