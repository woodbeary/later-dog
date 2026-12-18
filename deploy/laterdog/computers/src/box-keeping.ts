import { BOX_PROFILES } from "./box-machine";
import { profileKey } from "./box-routes";

export const KEEP_DAYS = 7;
export const ROUND_LIMIT_MS = 10 * 60_000;
export const RESTART_RETRY_MS = 30 * 60_000;
export const NOISE_DIRS = ["Cache", "Code Cache", "GPUCache", "GrShaderCache", "ShaderCache", ".cache", ".npm", "run", "locks"] as const;

export type DogSaves = Record<string, number>;

export interface CopyNote { dog: string; savedAt: string; bytes: number }

export function changedScript(dogs: string[], saves: DogSaves): string {
  const prune = NOISE_DIRS.map((name) => `-name '${name}'`).join(" -o ");
  const checks = dogs.map((dog) => {
    const since = Math.floor((saves[dog] ?? 0) / 1000);
    return `if [ -n "$(find '${BOX_PROFILES}/${dog}' -xdev \\( ${prune} \\) -prune -o -newermt @${since} -print -quit 2>/dev/null)" ]; then echo '${dog}'; fi`;
  });
  return ["set -u", ...checks].join("\n");
}

export function holdScript(uids: number[], hold: boolean): string {
  const signal = hold ? "STOP" : "CONT";
  return [...uids.filter((uid) => Number.isSafeInteger(uid) && uid > 0).map((uid) => `pkill -${signal} -U ${uid}`), "true"].join("\n");
}

export interface RestartKeep { present: string[]; saved: string[]; failed: string[]; unlisted?: true }

export function keptLine(keep: RestartKeep): string {
  const unchanged = keep.present.length - keep.saved.length;
  return `laterdog computers: [box] held ${keep.present.length} dogs and saved the ${keep.saved.length} with changes since their last copy before the restart${unchanged > 0 ? `; ${unchanged} had none` : ""}`;
}

export interface DiskUse { diskTotalBytes?: number; diskUsedBytes?: number }

export function diskNote(disk: DiskUse): string {
  const gb = (bytes: number) => (bytes / 1e9).toFixed(1);
  return disk.diskTotalBytes && disk.diskUsedBytes !== undefined ? `; the box's disk holds ${gb(disk.diskUsedBytes)} of ${gb(disk.diskTotalBytes)} GB, and a save needs room for the packed copy` : "";
}

export function restartPutOffLine(generation: number, keep: RestartKeep, disk: DiskUse, retryMs = RESTART_RETRY_MS): string {
  const why = keep.unlisted ? "the box did not say which dogs are on it, so none could be saved" : `${keep.failed.length} of its dogs with changes could not be saved (${keep.failed.join(", ")})`;
  return `laterdog computers: [box] generation ${generation} keeps running and does not restart: ${why}${diskNote(disk)}; it tries again after ${Math.round(retryMs / 60_000)} min`;
}

export function oldestSavedFirst(dogs: string[], saves: DogSaves): string[] {
  return [...dogs].sort((a, b) => (saves[a] ?? 0) - (saves[b] ?? 0));
}

export function changedDogs(out: string, asked: string[]): string[] {
  const wanted = new Set(asked);
  return [...new Set(out.split("\n").map((line) => line.trim()).filter((line) => wanted.has(line)))];
}

export function dailyPrefix(person: string, dog: string): string {
  return `box/${person}/profiles-daily/${dog}/`;
}

export function dailyKey(person: string, dog: string, day: string): string {
  return `${dailyPrefix(person, dog)}${day}.tgz`;
}

export function olderThanKept(keys: string[], keep = KEEP_DAYS): string[] {
  return [...keys].sort().reverse().slice(keep);
}

export async function keepDailyCopy(bucket: R2Bucket, person: string, dog: string, now: Date): Promise<string | undefined> {
  const key = profileKey(person, dog);
  const head = await bucket.head(key);
  if (!head) return undefined;
  const day = (head.customMetadata?.savedAt ?? head.uploaded.toISOString()).slice(0, 10);
  if (day === now.toISOString().slice(0, 10)) return undefined;
  const daily = dailyKey(person, dog, day);
  if (await bucket.head(daily)) return undefined;
  const old = await bucket.get(key);
  if (!old) return undefined;
  const sized = new FixedLengthStream(old.size);
  const piping = old.body.pipeTo(sized.writable);
  await bucket.put(daily, sized.readable, { customMetadata: old.customMetadata ?? {} });
  await piping;
  const listed = await bucket.list({ prefix: dailyPrefix(person, dog) });
  for (const stale of olderThanKept(listed.objects.map((object) => object.key))) await bucket.delete(stale);
  return daily;
}

export function savedLine(dog: string, bytes: number, ms: number, why: string): string {
  return `laterdog computers: [box] saved ${dog} (${why}): ${bytes} bytes in ${ms} ms`;
}

export function notSavedLine(dog: string, why: string, cause: string): string {
  return `laterdog computers: [box] could not save ${dog} (${why}): ${cause}`;
}

export function restoredLine(dog: string, copy: CopyNote | undefined, result: string): string {
  return copy ? `laterdog computers: [box] ${result} ${dog} from the copy saved ${copy.savedAt} (${copy.bytes} bytes)` : `laterdog computers: [box] ${result} ${dog}: no saved copy`;
}

export function foundStoppedLine(generation: number, seenRunningAt: number | undefined, copies: CopyNote[]): string {
  const seen = seenRunningAt ? new Date(seenRunningAt).toISOString() : "never";
  const listed = copies.length ? copies.map((copy) => `${copy.dog} ${copy.savedAt}`).join(", ") : "none";
  return `laterdog computers: [box] generation ${generation} had stopped without saving (last seen running ${seen}); each dog comes back from its last saved copy, and work after that copy is gone: ${listed}`;
}

export function roundLine(saved: string[], failed: string[], ms: number, waiting: string[] = []): string {
  const part = (count: number, word: string, dogs: string[]) => `${count} ${word}${dogs.length ? ` (${dogs.join(", ")})` : ""}`;
  return `laterdog computers: [box] save round: ${part(saved.length, "saved", saved)}, ${part(failed.length, "failed", failed)}, ${part(waiting.length, "left for the next round", waiting)}, ${ms} ms`;
}

export type BoxEventKind = "started" | "stopped" | "saved" | "not-saved" | "kept-daily" | "restored" | "not-restored" | "found-stopped" | "not-running" | "round" | "restart-put-off";

export interface BoxEvent { at: string; kind: BoxEventKind; dog?: string; line: string }

export function journalPrefix(person: string, day: string): string {
  return `box/${person}/journal/${day}/`;
}

export function journalKey(person: string, event: BoxEvent): string {
  return `${journalPrefix(person, event.at.slice(0, 10))}${event.at}-${event.kind}${event.dog ? `-${event.dog}` : ""}.json`;
}

export async function writeJournal(bucket: R2Bucket, person: string, event: BoxEvent): Promise<void> {
  await bucket.put(journalKey(person, event), JSON.stringify(event), { httpMetadata: { contentType: "application/json" } });
}
