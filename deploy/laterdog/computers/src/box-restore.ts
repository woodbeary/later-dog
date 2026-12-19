import { BOX_PROFILES } from "./box-machine";

export const RESTORE_RUNS = "/var/tmp/laterdog-box-restore";
export const UNPACK_LIMIT_MS = 20 * 60_000;

const DOG_ID = /^[A-Za-z0-9_-]{1,64}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const KEPT_REASON = 100;
const LATE = Symbol("late");

export interface UnpackPlaces { profiles: string; runs: string }

const BOX_PLACES: UnpackPlaces = { profiles: BOX_PROFILES, runs: RESTORE_RUNS };

export interface UnpackRun { stdout: ReadableStream<Uint8Array> }
export type UnpackBox = (argv: string[], copy: ReadableStream<Uint8Array>) => Promise<UnpackRun>;

export const unpackName = (dog: string): string => `laterdog-unpack-${dog}`;
export const stagingPlace = (dog: string, places: UnpackPlaces = BOX_PLACES): string => `${places.profiles}/.incoming-${dog}`;

export interface HomeOwner { uid: number; gid: number }

export function unpackScript(dog: string, owner: HomeOwner, sha256: string, places: UnpackPlaces = BOX_PLACES): string {
  if (!DOG_ID.test(dog)) throw new Error("bad dog id");
  if (![owner.uid, owner.gid].every((id) => Number.isInteger(id) && id >= 0)) throw new Error("bad owner");
  if (!SHA256.test(sha256)) throw new Error("bad checksum");
  const run = `${places.runs}/${dog}`;
  const staging = stagingPlace(dog, places);
  const home = `${places.profiles}/${dog}`;
  return [
    "set -u",
    `run='${run}'`,
    `staging='${staging}'`,
    `home='${home}'`,
    `old=$(cat "$run/pid" 2>/dev/null || true)`,
    `if [ -n "$old" ] && [ "$old" != "$$" ] && ps -o args= -p "$old" 2>/dev/null | grep -qF '${unpackName(dog)}'; then pkill -KILL -P "$old" 2>/dev/null; kill -KILL "$old" 2>/dev/null; fi`,
    `pkill -KILL -f -- "-C $staging\\$" 2>/dev/null`,
    `rm -rf "$run" "$staging"`,
    "umask 077",
    `mkdir -p "$run" "$staging" && mkfifo "$run/pipe" || { rm -rf "$run" "$staging"; echo 'refused the box could not make a place for the copy'; exit 0; }`,
    `echo $$ > "$run/pid"`,
    "sum=$(command -v sha256sum || echo 'shasum -a 256')",
    `$sum < "$run/pipe" | cut -d' ' -f1 > "$run/sum" &`,
    `tee "$run/pipe" | { tar -xzf - -C "$staging" 2> "$run/err"; echo $? > "$run/rc"; cat > /dev/null; }`,
    "wait",
    `rc=$(cat "$run/rc" 2>/dev/null || true)`,
    `got=$(cat "$run/sum" 2>/dev/null || true)`,
    `said=$(grep -v 'Exiting with failure status' "$run/err" 2>/dev/null | tail -n 1)`,
    `fail() { rm -rf "$staging" "$run"; echo "$1"; exit 0; }`,
    `[ "$got" = '${sha256}' ] || fail 'checksum what arrived differs from the saved copy'`,
    `[ "$rc" = 0 ] || fail "unreadable tar exit $rc $said"`,
    `[ -d "$staging/${dog}" ] || fail 'unreadable the copy holds no home for this dog'`,
    `chown -R -h ${owner.uid}:${owner.gid} "$staging/${dog}" && chmod 700 "$staging/${dog}" || fail 'refused the home could not be given to the dog'`,
    `rm -rf "$home"`,
    `mv "$staging/${dog}" "$home" || fail 'refused the home could not be put in place'`,
    `rm -rf "$staging" "$run"`,
    "echo ok",
  ].join("\n");
}

export function readUnpack(out: string): true | string {
  const last = out.trim().split("\n").at(-1)?.trim() ?? "";
  if (last === "ok") return true;
  const reason = /^(checksum|unreadable|refused) (.+)$/.exec(last);
  if (!reason) return "the unpack stopped without a result";
  return `${reason[1]}: ${reason[2]!.trim().slice(-KEPT_REASON)}`;
}

async function soon<T>(wanted: Promise<T>, ms: number): Promise<T | typeof LATE> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([wanted, new Promise<typeof LATE>((resolve) => { timer = setTimeout(() => resolve(LATE), Math.max(0, ms)); })]);
  } finally {
    clearTimeout(timer ?? null);
  }
}

export async function unpackFromStream(run: UnpackBox, dog: string, owner: HomeOwner, copy: ReadableStream<Uint8Array>, sha256: string, limitMs: number = UNPACK_LIMIT_MS, places: UnpackPlaces = BOX_PLACES): Promise<true | string> {
  try {
    const child = await run(["/bin/bash", "-c", unpackScript(dog, owner, sha256, places), unpackName(dog)], copy);
    const out = await soon(new Response(child.stdout).text(), limitMs);
    if (out === LATE) return `late: the copy was not unpacked within ${Math.round(limitMs / 60_000)} min`;
    return readUnpack(out);
  } catch (error) {
    return `failed: ${(error instanceof Error ? error.message : String(error)).slice(-KEPT_REASON)}`;
  }
}
