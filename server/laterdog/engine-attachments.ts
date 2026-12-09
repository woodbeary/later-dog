import type { EngineFileRoot } from "./engine-files.ts";

export const ATTACHMENT_ROOT = "attachments";

export const ATTACHMENT_NAME = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:\\.[a-z0-9]{1,16})?(?![A-Za-z0-9_-]|\\.[A-Za-z0-9])";
const NAME_ONLY = new RegExp(`^${ATTACHMENT_NAME}$`);

const literal = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const inJson = (value: string) => JSON.stringify(value).slice(1, -1);

export function attachmentRoot(dir: string): EngineFileRoot {
  return { id: ATTACHMENT_ROOT, path: dir, writable: false, readOnly: true };
}

export function isAttachmentName(name: string): boolean {
  return NAME_ONLY.test(name);
}

export function attachmentNames(text: string, dir: string): string[] {
  if (!text.includes(inJson(dir))) return [];
  const found = new Set<string>();
  for (const match of text.matchAll(new RegExp(`${literal(inJson(dir))}/(${ATTACHMENT_NAME})`, "g"))) found.add(match[1]!);
  return [...found];
}

export function placeAttachments(text: string, dir: string, placedDir: string, names: readonly string[]): string {
  if (placedDir === dir || names.length === 0) return text;
  const carried = new Set(names);
  const from = new RegExp(`${literal(inJson(dir))}/(${ATTACHMENT_NAME})`, "g");
  return text.replace(from, (whole, name: string) => carried.has(name) ? `${inJson(placedDir)}/${name}` : whole);
}
