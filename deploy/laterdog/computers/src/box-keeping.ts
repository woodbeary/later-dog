import { UNSENT_FOLDER } from "./unsent-work";
import { BOX_PROFILES, PLACE_LOCKS, PLACES } from "./box-machine";
import { BROWSER_PROFILE_DIRS, NOISE_ANYWHERE, NOISE_IN_BROWSER, NOISE_IN_HIDDEN_FOLDERS } from "./box-disposable";
import { PYTHON_REST_PLACE_CLEAN } from "./box-place-clean";
import { profileKey } from "./box-routes";
import { copyHome, homeFacts, removeHome } from "./box-changes";

export const KEEP_DAYS = 7;
export const ROUND_LIMIT_MS = 10 * 60_000;
export const RESTART_RETRY_MS = 30 * 60_000;
export const HEAVY_DOG_SAVE_BYTES = 500 * 1024 * 1024;
export const HEAVY_DOG_SAVE_EVERY_MS = 30 * 60_000;
export const HEAVY_DOG_PROMOTE_BYTES = 1536 * 1024 * 1024;
export const HEAVY_DOG_NOTICE_EVERY_MS = 6 * 60 * 60_000;
const named = (names: readonly string[]): string => `\\( ${names.map((name) => `-name '${name}'`).join(" -o ")} \\)`;
export function noisePrune(home: string): string {
  const browser = BROWSER_PROFILE_DIRS.map((dir) => `-path '${home}/${dir}/*'`).join(" -o ");
  return [
    named(NOISE_ANYWHERE),
    `\\( -path '${home}/*/.*' ${named(NOISE_IN_HIDDEN_FOLDERS)} \\)`,
    `\\( \\( ${browser} \\) ${named(NOISE_IN_BROWSER)} \\)`,
  ].join(" -o ");
}

export type DogSaves = Record<string, number>;
export type DogSizes = Record<string, number>;

export function saveDueForRound(dog: string, now: number, saves: DogSaves, sizes: DogSizes): boolean {
  const bytes = sizes[dog] ?? 0;
  if (bytes < HEAVY_DOG_SAVE_BYTES) return true;
  const last = saves[dog];
  return last === undefined || now - last >= HEAVY_DOG_SAVE_EVERY_MS;
}

export function heavyDogNoticeLine(dog: string, bytes: number): string {
  return `laterdog computers: [box] heavy dog ${dog} (${(bytes / 1024 ** 3).toFixed(1)} GB compressed) exceeds the ${(HEAVY_DOG_PROMOTE_BYTES / 1024 ** 3).toFixed(1)} GB shared-box threshold; keep its dedicated computer or move it off the shared box`;
}

export interface CopyNote { dog: string; savedAt: string; bytes: number }

export function changedScript(dogs: string[], saves: DogSaves): string {
  const checks = dogs.map((dog) => {
    const since = Math.floor((saves[dog] ?? 0) / 1000);
    return `if [ -n "$(find '${BOX_PROFILES}/${dog}' -xdev \\( ${noisePrune(`${BOX_PROFILES}/${dog}`)} \\) -prune -o -newermt @${since} -print -quit 2>/dev/null)" ]; then echo '${dog}'; fi`;
  });
  return ["set -u", ...checks].join("\n");
}

export const MAKE_ROOM_AT = 0.6;
export const ROOM_ENOUGH_AT = 0.45;
export const REST_AFTER_MS = 30 * 60_000;
export const ROOM_CHECK_EVERY_MS = 5 * 60_000;
export const NO_ROOM_NOTE_EVERY_MS = 30 * 60_000;

const DOG_ID = /^[A-Za-z0-9_-]{1,64}$/;
const SAFE_PATH = /^\/[A-Za-z0-9_./-]{1,200}$/;
const shellQuote = (value: string): string => `'${value.replace(/'/g, "'\\''")}'`;

export function restScript(dog: string, uid: number, savedAt: number, paths?: { profiles?: string; places?: string; locks?: string }): string {
  if (!DOG_ID.test(dog) || !Number.isSafeInteger(uid) || uid <= 0 || !(savedAt > 0)) return "echo 'kept unknown'";
  const profiles = paths?.profiles ?? BOX_PROFILES;
  const places = paths?.places ?? PLACES;
  const locks = paths?.locks ?? PLACE_LOCKS;
  if (!SAFE_PATH.test(profiles) || profiles.includes("..") || !SAFE_PATH.test(places) || places.includes("..") || !SAFE_PATH.test(locks) || locks.includes("..")) return "echo 'kept unknown'";
  const home = `${profiles}/${dog}`;
  const away = `${profiles}/.leaving-${dog}`;
  const place = `${places}/${dog}`;
  const prune = noisePrune(home);
  const cleanPlace = `python3 -I -c ${shellQuote(PYTHON_REST_PLACE_CLEAN)} '${place}' '${uid}' '${locks}'`;
  return [
    "set -u",
    `[ -d '${home}' ] || { echo 'kept missing'; exit 0; }`,
    `if pgrep -U ${uid} >/dev/null 2>&1; then echo 'kept working'; exit 0; fi`,
    `if [ -n "$(find '${home}' -xdev \\( ${prune} \\) -prune -o -newermt @${Math.floor(savedAt / 1000)} -print -quit 2>/dev/null)" ]; then echo 'kept changed'; exit 0; fi`,
    `kb=$(du -sk '${home}' 2>/dev/null | cut -f1)`,
    `{ [ ! -e '${away}' ] || btrfs subvolume delete '${away}' >/dev/null 2>&1 || rm -rf '${away}'; } && mv '${home}' '${away}' && { btrfs subvolume delete '${away}' >/dev/null 2>&1 || rm -rf '${away}'; } || exit 1`,
    `[ ! -d '${place}/tmp' ] || find '${place}/tmp' -mindepth 1 -delete 2>/dev/null || true`,
    `place_kb=$(${cleanPlace} 2>/dev/null || echo 0)`,
    `case "$place_kb" in ''|*[!0-9]*) place_kb=0 ;; esac`,
    `echo "gone $(( \${kb:-0} + place_kb ))"`,
  ].join("\n");
}

export type RestKept = "in use" | "working" | "changed" | "missing" | "unsaved" | "unsent" | "unknown";
export type Rested = { goneBytes: number } | { kept: RestKept };

export function rested(out: string): Rested {
  const gone = /^gone (\d+)$/m.exec(out);
  if (gone) return { goneBytes: Number(gone[1]) * 1024 };
  const kept = /^kept (working|changed|missing)$/m.exec(out);
  return { kept: (kept?.[1] as RestKept | undefined) ?? "unknown" };
}

export interface LeftHome { dog: string; bytes: number; savedAt: string }

const gigabytes = (bytes: number): string => (bytes / 1024 ** 3).toFixed(1);

export function madeRoomLine(left: LeftHome[], disk: DiskUse): string {
  const freed = left.reduce((sum, home) => sum + home.bytes, 0);
  const holds = disk.diskTotalBytes && disk.diskUsedBytes !== undefined ? `; the box's disk now holds ${gigabytes(Math.max(0, disk.diskUsedBytes - freed))} of ${gigabytes(disk.diskTotalBytes)} GB` : "";
  return `laterdog computers: [box] made room: took the ${left.length === 1 ? "home of 1 resting dog" : `homes of ${left.length} resting dogs`} off the box (${gigabytes(freed)} GB)${holds}; each comes back from its saved copy at its next use: ${left.map((home) => `${home.dog} ${home.savedAt}`).join(", ")}`;
}

export function noRoomLine(kept: Partial<Record<RestKept, number>>, disk: DiskUse): string {
  const why = Object.entries(kept).filter(([, count]) => count).map(([reason, count]) => `${count} ${reason}`).join(", ");
  return `laterdog computers: [box] the box's disk holds ${gigabytes(disk.diskUsedBytes ?? 0)} of ${gigabytes(disk.diskTotalBytes ?? 0)} GB and no dog's home can leave it${why ? ` (${why})` : ""}`;
}

export function holdScript(uids: number[], hold: boolean): string {
  const signal = hold ? "STOP" : "CONT";
  return [...uids.filter((uid) => Number.isSafeInteger(uid) && uid > 0).map((uid) => `pkill -${signal} -U ${uid}`), "true"].join("\n");
}

export interface RestartKeep { present: string[]; saved: string[]; failed: string[]; unsent?: string[]; givenUp?: true; unkept?: string[]; lost?: string[]; unlisted?: true; moving?: string[] }

export const SEND_TRIES = 4;
export const KEEP_TRIES_END = 2 * SEND_TRIES;
export const SEND_PASS_LIMIT_MS = 3 * 60_000;
export const SENDS_AT_ONCE = 4;
export const SEND_MEMORY_MS = 6 * 60 * 60_000;

export type SendTries = Record<string, { tries: number; at: number }>;

export function countSendTries(before: SendTries, failed: string[], notStarted: string[], now: number): SendTries {
  const recent = (dog: string) => (before[dog] && now - before[dog].at < SEND_MEMORY_MS ? before[dog].tries : 0);
  return Object.fromEntries([
    ...failed.map((dog) => [dog, { tries: recent(dog) + 1, at: now }]),
    ...notStarted.map((dog) => [dog, { tries: recent(dog), at: now }]),
  ]);
}

export function restartMayGo(keep: RestartKeep): boolean {
  return !keep.unlisted && keep.failed.length === 0 && !keep.unkept?.length && !keep.moving?.length && (!keep.unsent?.length || Boolean(keep.givenUp));
}

export function filesLeftLine(generation: number, keep: RestartKeep): string {
  const dogs = keep.unsent ?? [];
  const rest = keep.lost?.length ? `, but not all of it could be packed for ${keep.lost.join(", ")}: the rest does not come back` : "";
  return `laterdog computers: [box] generation ${generation} goes ahead though the working folder files of ${dogs.length} of its dogs could not be sent home in ${SEND_TRIES} tries (${dogs.join(", ")}); what could be packed is in each dog's home under ${UNSENT_FOLDER}/${rest}`;
}

export function keptLine(keep: RestartKeep): string {
  const unchanged = keep.present.length - keep.saved.length;
  return `laterdog computers: [box] held ${keep.present.length} dogs and saved the ${keep.saved.length} with changes since their last copy before the restart${unchanged > 0 ? `; ${unchanged} had none` : ""}`;
}

export interface DiskUse { diskTotalBytes?: number; diskUsedBytes?: number }

export function diskNote(disk: DiskUse): string {
  const gb = (bytes: number) => (bytes / 1e9).toFixed(1);
  return disk.diskTotalBytes && disk.diskUsedBytes !== undefined ? `; the box's disk holds ${gb(disk.diskUsedBytes)} of ${gb(disk.diskTotalBytes)} GB` : "";
}

export function keptBackReason(keep: RestartKeep): string {
  if (keep.unlisted) return "the box did not say which dogs are on it, so none could be saved";
  if (keep.moving?.length) return `${keep.moving.join(", ")} is moving to or from it`;
  return [
    ...(keep.failed.length ? [`${keep.failed.length} of its dogs with changes could not be saved (${keep.failed.join(", ")})`] : []),
    ...(keep.unsent?.length ? [`working folder files of ${keep.unsent.length} of its dogs could not be sent home (${keep.unsent.join(", ")})`] : []),
    ...(keep.unkept?.length ? [`those of ${keep.unkept.join(", ")} could not be packed into its home either`] : []),
  ].join(", and ");
}

export function restartPutOffLine(generation: number, keep: RestartKeep, disk: DiskUse, retryMs = RESTART_RETRY_MS): string {
  const why = keptBackReason(keep);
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

export async function keepDailyCopy(bucket: R2Bucket, person: string, dog: string, now: Date, keep?: string): Promise<string | undefined> {
  const key = profileKey(person, dog);
  const facts = await homeFacts(bucket, key);
  if (!facts) return undefined;
  const day = facts.savedAt.slice(0, 10);
  if (day === now.toISOString().slice(0, 10)) return undefined;
  const daily = dailyKey(person, dog, day);
  if (await bucket.head(daily)) return undefined;
  await copyHome(bucket, key, daily);
  const listed = await bucket.list({ prefix: dailyPrefix(person, dog) });
  for (const stale of olderThanKept(listed.objects.map((object) => object.key))) if (stale !== keep) await removeHome(bucket, stale);
  return daily;
}

export function savedLine(dog: string, bytes: number, ms: number, why: string, changesBytes?: number): string {
  const what = changesBytes === undefined ? `${bytes} bytes` : `${changesBytes} bytes of changes over its whole copy of ${bytes} bytes`;
  return `laterdog computers: [box] saved ${dog} (${why}): ${what} in ${ms} ms`;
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

export type BoxEventKind = "started" | "stopped" | "saved" | "not-saved" | "kept-daily" | "restored" | "not-restored" | "found-stopped" | "not-running" | "round" | "restart-put-off" | "made-room" | "no-room" | "went-back" | "not-went-back" | "slept" | "sleep-put-off" | "files-left" | "moved" | "not-moved";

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

export const DISK_REPORT_SCRIPT = [
  "echo '# system'",
  "timeout 40 du -sxk /usr /opt /var/cache /var/lib/apt /var/tmp /tmp /root /home/dog/.cache 2>/dev/null",
  "echo '# dogs'",
  "timeout 40 du -sxk /var/lib/laterdog/dogs/* /home/dog/box/* 2>/dev/null | sort -rn | head -12",
  "echo '# folders'",
  "{ timeout 40 du -xk --max-depth=3 /var/lib/laterdog/dogs 2>/dev/null | awk -F/ 'NF>=7'; timeout 20 du -xk --max-depth=2 /home/dog/box 2>/dev/null | awk -F/ 'NF>=6'; } | sort -rn | head -15",
  "echo '# held'",
  "timeout 10 find /proc/[0-9]*/fd -lname '*(deleted)' 2>/dev/null | wc -l",
].join("\n");

const readable = (kb: number): string => kb >= 1024 * 1024 ? `${(kb / 1024 / 1024).toFixed(1)} GB` : `${Math.round(kb / 1024)} MB`;

export function diskReportLine(out: string): string {
  const parts: Record<string, string[]> = {};
  let at = "";
  for (const line of out.split("\n")) {
    if (line.startsWith("# ")) { at = line.slice(2); parts[at] = []; continue; }
    if (at && line.trim()) parts[at]!.push(line.trim());
  }
  const sized = (rows: string[] = []) => rows.flatMap((row) => {
    const [kb, ...path] = row.split(/\s+/);
    const amount = Number(kb);
    return Number.isFinite(amount) && amount >= 50 * 1024 ? [`${path.join(" ").replace("/var/lib/laterdog/dogs/", "dog-place ").replace("/home/dog/box/", "dog-home ")} ${readable(amount)}`] : [];
  });
  return `laterdog computers: [box] where the disk goes: system ${sized(parts.system).join(", ") || "-"}; dogs ${sized(parts.dogs).join(", ") || "-"}; biggest folders ${sized(parts.folders).join(", ") || "-"}; ${Number(parts.held?.[0] ?? 0)} deleted files still held open`;
}
