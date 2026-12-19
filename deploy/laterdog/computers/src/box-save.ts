import { BOX_PROFILES } from "./box-machine";

export const SAVE_RUNS = "/var/tmp/laterdog-box-save";
export const PACK_LIMIT_MS = 12 * 60_000;
export const PACK_POLL_MS = 5_000;
export const PACK_FIRST_LOOK_MS = 250;
export const PACK_COMPRESSION = "gzip -1";
export const PACK_EXCLUDES = ["home/.cache/laterdog-apt", "home/.cache/laterdog-apt.lock", "Cache", "Code Cache", "GPUCache", "GrShaderCache", "ShaderCache", "Singleton*", "*.tmp", ".Xauthority"] as const;

const DOG_ID = /^[A-Za-z0-9_-]{1,64}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const FILES_CHANGED_WHILE_READ = 1;
const KEPT_REASON = 100;

export interface PackPlaces { profiles: string; runs: string }

const BOX_PLACES: PackPlaces = { profiles: BOX_PROFILES, runs: SAVE_RUNS };

export const packFile = (dog: string, places: PackPlaces = BOX_PLACES): string => `${places.runs}/${dog}/home.tgz`;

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

export function beginPackScript(dog: string, places: PackPlaces = BOX_PLACES): string {
  if (!DOG_ID.test(dog)) return "echo refused";
  const run = `${places.runs}/${dog}`;
  const excludes = PACK_EXCLUDES.map((pattern) => `--exclude='${pattern}'`).join(" ");
  return [
    "set -u",
    ...clearLines(places.runs),
    `[ -d '${places.profiles}/${dog}' ] || { echo missing; exit 0; }`,
    "umask 077",
    `mkdir -p '${run}' || { echo refused; exit 0; }`,
    `cat > '${run}/pack.sh' <<'LATERDOG_PACK'`,
    `echo $$ > '${run}/pid'`,
    `tar -cf '${run}/home.tgz' --use-compress-program='${PACK_COMPRESSION}' ${excludes} -C '${places.profiles}' '${dog}' 2> '${run}/err'`,
    "rc=$?",
    `if [ "$rc" -le ${FILES_CHANGED_WHILE_READ} ]; then (sha256sum '${run}/home.tgz' 2>/dev/null || shasum -a 256 '${run}/home.tgz') | cut -d' ' -f1 > '${run}/sum'; fi`,
    `echo "$rc" > '${run}/rc'`,
    "LATERDOG_PACK",
    `nohup $(command -v setsid) bash '${run}/pack.sh' >/dev/null 2>&1 &`,
    "echo started",
  ].join("\n");
}

export function packStateScript(dog: string, places: PackPlaces = BOX_PLACES): string {
  if (!DOG_ID.test(dog)) return "echo gone";
  const run = `${places.runs}/${dog}`;
  return [
    `run='${run}'`,
    `if [ -f "$run/rc" ]; then`,
    `  echo "rc $(cat "$run/rc")"`,
    `  echo "bytes $(wc -c < "$run/home.tgz" 2>/dev/null | tr -d ' ')"`,
    `  echo "sum $(cat "$run/sum" 2>/dev/null)"`,
    `  echo "said $(grep -v 'Exiting with failure status' "$run/err" 2>/dev/null | tail -n 1)"`,
    `elif [ ! -d "$run" ]; then echo gone`,
    `elif [ -f "$run/pid" ] && ! kill -0 "$(cat "$run/pid")" 2>/dev/null && [ ! -f "$run/rc" ]; then echo gone`,
    "else echo packing",
    "fi",
  ].join("\n");
}

export interface Packed { state: "packed"; bytes: number; sha256: string; changed: boolean }
export type Pack = Packed | { state: "packing" } | { state: "failed"; reason: string };

export function readPack(out: string): Pack {
  const rc = /^rc (\d+)$/m.exec(out);
  if (!rc) return /^packing$/m.test(out) ? { state: "packing" } : { state: "failed", reason: "the pack stopped without a result" };
  const code = Number(rc[1]);
  if (code > FILES_CHANGED_WHILE_READ) {
    const said = (/^said (.*)$/m.exec(out)?.[1] ?? "").trim();
    return { state: "failed", reason: said ? `tar exit ${code}: ${said.slice(-KEPT_REASON)}` : `tar exit ${code}` };
  }
  const bytes = Number(/^bytes (\d+)$/m.exec(out)?.[1]);
  const sha256 = /^sum (\S+)$/m.exec(out)?.[1] ?? "";
  if (!Number.isSafeInteger(bytes) || bytes <= 0 || !SHA256.test(sha256)) return { state: "failed", reason: "the packed copy could not be read" };
  return { state: "packed", bytes, sha256, changed: code === FILES_CHANGED_WHILE_READ };
}

export interface PackTimes { limitMs?: number; pollMs?: number; wait?: (ms: number) => Promise<void>; now?: () => number }

export type BoxShell = (script: string) => Promise<string | undefined>;

export async function packOnBox(sh: BoxShell, dog: string, times: PackTimes = {}, places: PackPlaces = BOX_PLACES): Promise<Packed | string> {
  const limitMs = times.limitMs ?? PACK_LIMIT_MS;
  const pollMs = times.pollMs ?? PACK_POLL_MS;
  const wait = times.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = times.now ?? Date.now;
  const begun = (await sh(beginPackScript(dog, places)))?.trim();
  if (begun === "missing") return "this dog has no home on the box";
  if (begun !== "started") return `the box did not start the pack${begun ? ` (${begun.slice(-KEPT_REASON)})` : ""}`;
  const until = now() + limitMs;
  for (let pause = Math.min(pollMs, PACK_FIRST_LOOK_MS); ; pause = Math.min(pollMs, pause * 2)) {
    await wait(pause);
    const out = await sh(packStateScript(dog, places));
    const pack: Pack = out?.trim() ? readPack(out) : { state: "packing" };
    if (pack.state === "packed") return pack;
    if (pack.state === "failed") {
      await sh(clearPackScript(places));
      return `this dog's home could not be packed: ${pack.reason}`;
    }
    if (now() >= until) {
      await sh(clearPackScript(places));
      return `this dog's home could not be packed: the pack was stopped after ${Math.round(limitMs / 60_000)} min`;
    }
  }
}
