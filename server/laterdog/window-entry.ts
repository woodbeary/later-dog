import { readFileSync } from "node:fs";
import { join } from "node:path";

const SCRIPT_TAG = /<script\b[^>]*>/g;
const MODULE = /\btype="module"/;
const SOURCE = /\bsrc="(\/assets\/[^"]+)"/;

export function entryOf(page: string): string | null {
  for (const [tag] of page.matchAll(SCRIPT_TAG)) {
    const source = MODULE.test(tag) ? SOURCE.exec(tag)?.[1] : undefined;
    if (source) return source;
  }
  return null;
}

export function windowEntry(staticDir: string | null | undefined, read: (path: string) => string = (path) => readFileSync(path, "utf8")): string | null {
  if (!staticDir) return null;
  try {
    return entryOf(read(join(staticDir, "index.html")));
  } catch {
    return null;
  }
}
