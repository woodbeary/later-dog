import { BOX_PROFILES } from "./box-machine";
import { dogPackExcludes } from "./box-disposable";

export const SAVE_RUNS = "/var/tmp/laterdog-box-save";
export const SAVE_LISTS = "/var/lib/laterdog-box-save";
export const NO_LIST = "the box holds no list of this dog's last whole copy";
export const PACK_LIMIT_MS = 30 * 60_000;
export const PACK_EXIT_MS = 30_000;
export const PACK_COMPRESSION = "gzip -1";
export const SAVE_RULES = 2;
export const PART_BYTES = 8 * 1024 * 1024;
export const PARTS_AT_ONCE = 3;

const DOG_ID = /^[A-Za-z0-9_-]{1,64}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const FILES_CHANGED_WHILE_READ = 1;
const GONE_BEFORE_READ = ": (Warning: )?(Cannot (stat|open|savedir|readlink): No such file or directory|File removed before we read it)$";
const NOT_A_FAILURE = ": (file changed as we read it|socket ignored|door ignored|Directory is new|Directory has been renamed( from .*)?|File shrank by [0-9]+ bytes?.*)$|Exiting with failure status due to previous errors$";
const KEPT_REASON = 100;

export interface PackPlaces { profiles: string; runs: string; lists: string }

const BOX_PLACES: PackPlaces = { profiles: BOX_PROFILES, runs: SAVE_RUNS, lists: SAVE_LISTS };
const LISTED = "--no-check-device";

export const packProgram = (dog: string, places: PackPlaces = BOX_PLACES): string => `${places.runs}/${dog}/pack.sh`;

function clearLines(runs: string): string[] {
  return [
    `for old in '${runs}'/*; do`,
    `  [ -d "$old" ] || continue`,
    `  pid=$(cat "$old/pid" 2>/dev/null || true)`,
    `  if [ -n "$pid" ] && ps -o args= -p "$pid" 2>/dev/null | grep -qF "$old/pack.sh"; then pkill -KILL -s "$pid" 2>/dev/null; pkill -KILL -P "$pid" 2>/dev/null; kill -KILL "$pid" 2>/dev/null; fi`,
    `  rm -rf "$old"`,
    "done",
  ];
}

export function clearPackScript(places: PackPlaces = BOX_PLACES): string {
  return ["set -u", ...clearLines(places.runs), "echo cleared"].join("\n");
}

function wholeLines(lists: string): string[] {
  return [
    "listed=()",
    `if tar --version 2>/dev/null | grep -q 'GNU tar' && mkdir -p '${lists}' && rm -f '${lists}/next.snar'; then listed=(--listed-incremental='${lists}/next.snar' ${LISTED}); fi`,
  ];
}

function changesLines(lists: string, run: string): string[] {
  return [`cp -f '${lists}/base.snar' '${run}/work.snar' || { : > '${run}/pipe'; wait; echo 2 > '${run}/rc'; exit 0; }`, `listed=(--listed-incremental='${run}/work.snar' ${LISTED})`];
}

export function beginPackScript(dog: string, places: PackPlaces = BOX_PLACES, over?: string): string {
  if (!DOG_ID.test(dog) || (over !== undefined && !SHA256.test(over))) return "echo refused";
  const run = `${places.runs}/${dog}`;
  const lists = `${places.lists}/${dog}`;
  const excludes = dogPackExcludes(dog).map((pattern) => `--exclude='${pattern}'`).join(" ");
  return [
    "set -u",
    ...clearLines(places.runs),
    `[ -d '${places.profiles}/${dog}' ] || { echo missing; exit 0; }`,
    ...(over ? [`[ -f '${lists}/base.snar' ] && [ "$(cat '${lists}/over' 2>/dev/null)" = '${over} ${SAVE_RULES}' ] || { echo nolist; exit 0; }`] : []),
    "umask 077",
    `mkdir -p '${run}' && mkfifo '${run}/pipe' || { echo refused; exit 0; }`,
    `cat > '${run}/pack.sh' <<'LATERDOG_PACK' || { echo refused; exit 0; }`,
    `echo $$ > '${run}/pid'`,
    "umask 077",
    "sum=$(command -v sha256sum || echo 'shasum -a 256')",
    `$sum < '${run}/pipe' | cut -d' ' -f1 > '${run}/sum' &`,
    ...(over ? changesLines(lists, run) : wholeLines(lists)),
    `tar -cf - "\${listed[@]}" --use-compress-program='${PACK_COMPRESSION}' ${excludes} -C '${places.profiles}' '${dog}' 2> '${run}/err' | tee '${run}/pipe'`,
    "rc=${PIPESTATUS[0]}",
    "wait",
    `if [ "$rc" = 2 ] && grep -qE '${GONE_BEFORE_READ}' '${run}/err' && ! grep -qvE '${GONE_BEFORE_READ}|${NOT_A_FAILURE}' '${run}/err'; then rc=${FILES_CHANGED_WHILE_READ}; fi`,
    `echo "$rc" > '${run}/rc'`,
    "LATERDOG_PACK",
    "echo started",
  ].join("\n");
}

export const LIST_EARLIER_S = 2;

export function adoptListScript(dog: string, whole: string, places: PackPlaces = BOX_PLACES): string {
  if (!DOG_ID.test(dog) || !SHA256.test(whole)) return "echo none";
  const lists = `${places.lists}/${dog}`;
  return [
    `lists='${lists}'`,
    `none() { rm -rf "$lists"; echo none; exit 0; }`,
    `[ -f "$lists/next.snar" ] || none`,
    `head -n 1 "$lists/next.snar" | grep -Eq '^GNU tar-[0-9.]+-2$' || none`,
    `IFS= read -r -d '' at < <(tail -n +2 "$lists/next.snar") || none`,
    `case "$at" in ''|*[!0-9]*) none ;; esac`,
    `{ head -n 1 "$lists/next.snar"; tail -n +2 "$lists/next.snar" | { IFS= read -r -d '' was; printf '%s\\0' "$((was - ${LIST_EARLIER_S}))"; cat; }; } > "$lists/early.snar" || none`,
    `rm -f "$lists/next.snar"`,
    `mv -f "$lists/early.snar" "$lists/base.snar" && printf '%s' '${whole} ${SAVE_RULES}' > "$lists/over" || none`,
    "echo adopted",
  ].join("\n");
}

export function dropListScript(dog: string, places: PackPlaces = BOX_PLACES): string {
  return DOG_ID.test(dog) ? `rm -rf '${places.lists}/${dog}'; echo dropped` : "echo refused";
}

export function packStateScript(dog: string, places: PackPlaces = BOX_PLACES): string {
  if (!DOG_ID.test(dog)) return "echo gone";
  const run = `${places.runs}/${dog}`;
  return [
    `run='${run}'`,
    `[ -d "$run" ] || { echo gone; exit 0; }`,
    `echo "rc $(cat "$run/rc" 2>/dev/null)"`,
    `echo "sum $(cat "$run/sum" 2>/dev/null)"`,
    `echo "said $(grep -v 'Exiting with failure status' "$run/err" 2>/dev/null | tail -n 1)"`,
  ].join("\n");
}

export type PackEnd = { state: "packed"; sha256: string; changed: boolean } | { state: "failed"; reason: string };

export function readPack(out: string): PackEnd {
  const said = (/^said (.*)$/m.exec(out)?.[1] ?? "").trim().slice(-KEPT_REASON);
  const why = (reason: string): PackEnd => ({ state: "failed", reason: said ? `${reason}: ${said}` : reason });
  if (!/^rc /m.test(out)) return why("the pack stopped without a result");
  const rc = /^rc (\d+)$/m.exec(out);
  if (!rc) return why("the pack ended and the box could not write down how");
  const code = Number(rc[1]);
  if (code > FILES_CHANGED_WHILE_READ) return why(`tar exit ${code}`);
  const sha256 = /^sum (\S+)$/m.exec(out)?.[1] ?? "";
  if (!SHA256.test(sha256)) return { state: "failed", reason: "the box's checksum of the copy could not be read" };
  return { state: "packed", sha256, changed: code === FILES_CHANGED_WHILE_READ };
}

export interface Packed { bytes: number; sha256: string; changed: boolean }
export interface PackRun { stdout: ReadableStream<Uint8Array> | null; exitCode?: Promise<number> }
export type BoxShell = (script: string) => Promise<string | undefined>;
export interface PackBox { sh: BoxShell; run: (argv: string[]) => Promise<PackRun> }
export type PartSink = (index: number, part: Uint8Array) => Promise<void>;
export interface PackTimes { limitMs?: number; exitMs?: number; partBytes?: number; atOnce?: number; now?: () => number }

const LATE = Symbol("late");

async function soon<T>(wanted: Promise<T>, ms: number): Promise<T | typeof LATE> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([wanted, new Promise<typeof LATE>((resolve) => { timer = setTimeout(() => resolve(LATE), Math.max(0, ms)); })]);
  } finally {
    clearTimeout(timer ?? null);
  }
}

const hex = (bytes: ArrayBuffer): string => [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");

async function inParts(stream: ReadableStream<Uint8Array>, sink: PartSink, partBytes: number, atOnce: number, leftMs: () => number): Promise<{ bytes: number; sha256: string } | typeof LATE> {
  const sending = new Set<Promise<void>>();
  const broken: unknown[] = [];
  const send = async (at: number, bytes: Uint8Array): Promise<void> => {
    const one: Promise<void> = sink(at, bytes).catch((error: unknown) => { broken.push(error); }).finally(() => { sending.delete(one); });
    sending.add(one);
    if (sending.size >= atOnce) await Promise.race(sending);
    if (broken.length) throw broken[0];
  };
  const reader = stream.getReader();
  const hasher = new crypto.DigestStream("SHA-256");
  const hashing = hasher.getWriter();
  let part = new Uint8Array(partBytes);
  let filled = 0;
  let index = 0;
  let bytes = 0;
  try {
    for (;;) {
      const read = await soon(reader.read(), leftMs());
      if (read === LATE) return LATE;
      if (read.done) break;
      const chunk = read.value;
      bytes += chunk.byteLength;
      await hashing.write(chunk);
      for (let at = 0; at < chunk.byteLength; ) {
        const take = Math.min(partBytes - filled, chunk.byteLength - at);
        part.set(chunk.subarray(at, at + take), filled);
        filled += take;
        at += take;
        if (filled === partBytes) {
          await send(index, part);
          index += 1;
          part = new Uint8Array(partBytes);
          filled = 0;
        }
      }
    }
    if (filled > 0) await send(index, part.subarray(0, filled));
    await Promise.all(sending);
    if (broken.length) throw broken[0];
    await hashing.close();
    return { bytes, sha256: hex(await hasher.digest) };
  } finally {
    await reader.cancel().catch(() => undefined);
    await Promise.all(sending);
  }
}

export async function packInParts(box: PackBox, dog: string, sink: PartSink, times: PackTimes = {}, places: PackPlaces = BOX_PLACES, over?: string): Promise<Packed | string> {
  const limitMs = times.limitMs ?? PACK_LIMIT_MS;
  const now = times.now ?? Date.now;
  const begun = (await box.sh(beginPackScript(dog, places, over)))?.trim();
  if (begun === "missing") return "this dog has no home on the box";
  if (begun === "nolist") return NO_LIST;
  if (begun !== "started") return `the box did not start the pack${begun ? ` (${begun.slice(-KEPT_REASON)})` : ""}`;
  const failed = (reason: string): string => `this dog's home could not be packed: ${reason}`;
  try {
    const until = now() + limitMs;
    const child = await box.run(["/bin/bash", packProgram(dog, places)]);
    if (!child.stdout) return failed("the box gave no copy");
    const sent = await inParts(child.stdout, sink, times.partBytes ?? PART_BYTES, Math.max(1, times.atOnce ?? PARTS_AT_ONCE), () => until - now());
    if (sent === LATE) return failed(`the pack was stopped after ${Math.round(limitMs / 60_000)} min`);
    if (child.exitCode) await soon(child.exitCode.catch(() => undefined), times.exitMs ?? PACK_EXIT_MS);
    const end = readPack((await box.sh(packStateScript(dog, places))) ?? "");
    if (end.state === "failed") return failed(end.reason);
    if (sent.bytes <= 0) return failed("the copy that arrived is empty");
    if (end.sha256 !== sent.sha256) return failed("the copy that arrived differs from the one the box packed");
    return { bytes: sent.bytes, sha256: sent.sha256, changed: end.changed };
  } catch (error) {
    return failed(error instanceof Error ? error.message : String(error));
  } finally {
    await box.sh(clearPackScript(places));
  }
}
