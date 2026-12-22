import { BOX_PROFILES } from "./box-machine";

export const RESTORE_RUNS = "/var/tmp/laterdog-box-restore";
export const UNPACK_LIMIT_MS = 45 * 60_000;

const DOG_ID = /^[A-Za-z0-9_-]{1,64}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const KEPT_REASON = 100;
const LATE = Symbol("late");

export interface UnpackPlaces { profiles: string; runs: string }

const BOX_PLACES: UnpackPlaces = { profiles: BOX_PROFILES, runs: RESTORE_RUNS };

export interface UnpackRun { stdout: ReadableStream<Uint8Array>; kill?(signal?: number): void }
export type UnpackBox = (argv: string[], copy: ReadableStream<Uint8Array>) => Promise<UnpackRun>;

export const unpackName = (dog: string): string => `laterdog-unpack-${dog}`;
export const stagingPlace = (dog: string, places: UnpackPlaces = BOX_PLACES): string => `${places.profiles}/.incoming-${dog}`;

export interface HomeOwner { uid: number; gid: number }

function checked(dog: string, owner: HomeOwner, sha256: string): void {
  if (!DOG_ID.test(dog)) throw new Error("bad dog id");
  if (![owner.uid, owner.gid].every((id) => Number.isInteger(id) && id >= 0)) throw new Error("bad owner");
  if (!SHA256.test(sha256)) throw new Error("bad checksum");
}

function placeLines(dog: string, places: UnpackPlaces): string[] {
  return ["set -u", `run='${places.runs}/${dog}'`, `staging='${stagingPlace(dog, places)}'`, `home='${places.profiles}/${dog}'`];
}

function readLines(tar: string): string[] {
  return [
    `echo $$ > "$run/pid"`,
    "sum=$(command -v sha256sum || echo 'shasum -a 256')",
    `$sum < "$run/pipe" | cut -d' ' -f1 > "$run/sum" &`,
    `tee "$run/pipe" | { ${tar} -C "$staging" 2> "$run/err"; echo $? > "$run/rc"; cat > /dev/null; }`,
    "wait",
    `rc=$(cat "$run/rc" 2>/dev/null || true)`,
    `got=$(cat "$run/sum" 2>/dev/null || true)`,
    `said=$(grep -v 'Exiting with failure status' "$run/err" 2>/dev/null | tail -n 1)`,
    `fail() { rm -rf "$staging" "$run"; echo "$1"; exit 0; }`,
  ];
}

function checkLines(dog: string, sha256: string): string[] {
  return [
    `[ "$got" = '${sha256}' ] || fail 'checksum what arrived differs from the saved copy'`,
    `[ "$rc" = 0 ] || fail "unreadable tar exit $rc $said"`,
    `[ -d "$staging/${dog}" ] || fail 'unreadable the copy holds no home for this dog'`,
  ];
}

function placeHomeLines(dog: string, owner: HomeOwner): string[] {
  return [
    `chown -R -h ${owner.uid}:${owner.gid} "$staging/${dog}" && chmod 700 "$staging/${dog}" || fail 'refused the home could not be given to the dog'`,
    `rm -rf "$home"`,
    `mv "$staging/${dog}" "$home" || fail 'refused the home could not be put in place'`,
    `rm -rf "$staging" "$run"`,
    "echo ok",
  ];
}

export function applyChangesScript(dog: string, owner: HomeOwner, sha256: string, places: UnpackPlaces = BOX_PLACES): string {
  checked(dog, owner, sha256);
  return [
    ...placeLines(dog, places),
    `[ -d "$staging/${dog}" ] || { rm -rf "$staging" "$run"; echo 'refused the whole copy was not waiting for its changes'; exit 0; }`,
    `rm -rf "$run"`,
    "umask 077",
    `mkdir -p "$run" && mkfifo "$run/pipe" || { rm -rf "$run" "$staging"; echo 'refused the box could not make a place for the changes'; exit 0; }`,
    ...readLines("tar --listed-incremental=/dev/null -xpzf -"),
    ...checkLines(dog, sha256),
    ...placeHomeLines(dog, owner),
  ].join("\n");
}

export function unpackScript(dog: string, owner: HomeOwner, sha256: string, places: UnpackPlaces = BOX_PLACES, changesFollow = false): string {
  checked(dog, owner, sha256);
  return [
    ...placeLines(dog, places),
    `old=$(cat "$run/pid" 2>/dev/null || true)`,
    `if [ -n "$old" ] && [ "$old" != "$$" ] && ps -o args= -p "$old" 2>/dev/null | grep -qF '${unpackName(dog)}'; then pkill -KILL -P "$old" 2>/dev/null; kill -KILL "$old" 2>/dev/null; fi`,
    `pkill -KILL -f -- "-C $staging\\$" 2>/dev/null`,
    `rm -rf "$run" "$staging"`,
    "umask 077",
    `mkdir -p "$run" "$staging" && mkfifo "$run/pipe" || { rm -rf "$run" "$staging"; echo 'refused the box could not make a place for the copy'; exit 0; }`,
    ...readLines("tar -xpzf -"),
    ...checkLines(dog, sha256),
    ...(changesFollow ? [`rm -rf "$run"`, "echo staged"] : placeHomeLines(dog, owner)),
  ].join("\n");
}

export function readUnpack(out: string, wanted: "ok" | "staged" = "ok"): true | string {
  const last = out.trim().split("\n").at(-1)?.trim() ?? "";
  if (last === wanted) return true;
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

export interface ChangesToApply { open: () => Promise<ReadableStream<Uint8Array> | undefined>; sha256: string }

export async function unpackFromStream(run: UnpackBox, dog: string, owner: HomeOwner, copy: ReadableStream<Uint8Array>, sha256: string, limitMs: number = UNPACK_LIMIT_MS, places: UnpackPlaces = BOX_PLACES, changes?: ChangesToApply): Promise<true | string> {
  const step = async (script: string, from: ReadableStream<Uint8Array>, wanted: "ok" | "staged", what: string): Promise<true | string> => {
    const child = await run(["/bin/bash", "-c", script, unpackName(dog)], from);
    const out = await soon(new Response(child.stdout).text(), limitMs);
    if (out === LATE) {
      child.kill?.(9);
      return `late: ${what} not unpacked within ${Math.round(limitMs / 60_000)} min`;
    }
    return readUnpack(out, wanted);
  };
  try {
    const whole = await step(unpackScript(dog, owner, sha256, places, Boolean(changes)), copy, changes ? "staged" : "ok", "the copy was");
    if (whole !== true || !changes) return whole;
    const late = await changes.open().catch(() => undefined);
    const applied = await step(applyChangesScript(dog, owner, changes.sha256, places), late ?? (new Blob().stream() as ReadableStream<Uint8Array>), "ok", "the changes were");
    if (!late) return "changes refused: the changes stored beside this copy could not be read";
    return applied === true ? true : `changes ${applied}`;
  } catch (error) {
    return `failed: ${(error instanceof Error ? error.message : String(error)).slice(-KEPT_REASON)}`;
  }
}
