import type { NativeHelperNote } from "./native-runs.ts";

export function helperNoteAge(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (!(minutes >= 1)) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours} hr ago` : `${Math.floor(hours / 24)} days ago`;
}

export function helperNoteLine(note: NativeHelperNote | undefined, now: number): string | null {
  const text = note?.text.trim();
  if (!text || !Number.isFinite(note!.at)) return null;
  return `${text} · ${helperNoteAge(Math.max(0, now - note!.at))}`;
}
