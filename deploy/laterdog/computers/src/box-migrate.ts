import type { ComputerView, ExecResult, Result } from "./computer";
import type { ExecInput } from "./inputs";
import { profileKey } from "./box-routes";

export const MOVE_DIR = "/tmp/laterdog-box-move";
export const PACK_RUN = "/tmp/laterdog-box-pack";
export const PACK_LIMIT_MS = 45 * 60_000;
export const PACK_POLL_MS = 15_000;
export const MOVE_PART_BYTES = 15 * 1024 * 1024;
export const SNAPSHOT_LIFE_DAYS = 30;
const DAY_MS = 24 * 60 * 60_000;
const SHA256 = /^[0-9a-f]{64}$/;

export interface MovableComputer {
  describe(): Promise<Result<ComputerView>>;
  wake(input?: { fullAllowance?: boolean; patientBoot?: boolean }): Promise<Result<ComputerView>>;
  exec(input: ExecInput): Promise<Result<ExecResult>>;
  readFile(path: string): Promise<Result<Uint8Array>>;
}

export interface InventoryRow {
  computer: string;
  name: string;
  state: string;
  lastActiveAt: string;
  snapshotAt: string | null;
  snapshotDaysLeft: number | null;
  packaged: { bytes: number; sha256: string; savedAt: string } | null;
}

export function inventoryRow(view: ComputerView, packaged: InventoryRow["packaged"], now = Date.now()): InventoryRow {
  const taken = view.snapshotAt ? Date.parse(view.snapshotAt) : NaN;
  return {
    computer: view.id, name: view.name, state: view.state, lastActiveAt: view.lastActiveAt, snapshotAt: view.snapshotAt ?? null,
    snapshotDaysLeft: Number.isFinite(taken) ? Math.floor((taken + SNAPSHOT_LIFE_DAYS * DAY_MS - now) / DAY_MS) : null,
    packaged,
  };
}

export const CLI_LOGINS = [".config/gh", ".ssh", ".npmrc", ".gitconfig", ".git-credentials", ".netrc", ".docker/config.json"] as const;
export const LEFT_OUT_DIRS = [".cache", "box", ".laterdog-engine/cli", ".laterdog-engine/run", ".laterdog-engine/locks", ".laterdog-engine/fs-tools", ".npm", ".pnpm-store", ".local/share/pnpm"] as const;
export const LEFT_OUT_NAMES = ["node_modules", "Cache", "Code Cache", "GPUCache", "CacheStorage"] as const;
export const KEEPER_FILES = ["auth.json", ".credentials.json", "oauth_creds.json", "acp_token.json"] as const;
export const CACHES_CLEARED_WHEN_FULL = [".cache", ".npm/_cacache"] as const;
export const ROOM_KEPT_BYTES = 256 * 1024 * 1024;

const LIST_SCRIPT = `import os,sys
home,out=sys.argv[1],sys.argv[2]
keeper=set(sys.argv[3].split(","))
budget=int(sys.argv[4])
raw=open(out+"/all","rb").read().split(b"\\0")
keep=[];files=content=links=unreadable=signins=skipped=skippedbytes=0
rows=[entry.split(b"\\t",2) for entry in raw if entry]
if budget>0: rows.sort(key=lambda row:int(row[1]))
for kind,size,path in rows:
  name=path.rsplit(b"/",1)[-1].decode("utf-8","replace")
  if name.startswith("Singleton") and path.startswith((b".config/chromium/", b"chromium/")): continue
  if path.startswith(b".laterdog-engine/") and name in keeper: signins+=1; continue
  full=os.path.join(home.encode(),path)
  if kind==b"l": links+=1; keep.append(path); continue
  if not os.access(full,os.R_OK): unreadable+=1; continue
  if budget>0 and content+int(size)>budget: skipped+=1; skippedbytes+=int(size); continue
  files+=1; content+=int(size); keep.append(path)
open(out+"/list","wb").write(b"\\0".join(keep)+(b"\\0" if keep else b""))
print("files",files);print("content",content);print("links",links);print("unreadable",unreadable);print("signins",signins);print("skipped",skipped);print("skippedbytes",skippedbytes)
`;

export function packScript(dog: string): string {
  const prune = [...LEFT_OUT_DIRS.map((path) => `-path './${path}'`), ...LEFT_OUT_NAMES.map((name) => `-name '${name}'`)].join(" -o ");
  const cli = CLI_LOGINS.map((path) => `[ -e "$HOME/${path}" ] && cli+=("${path}")`).join("; ");
  return [
    "set -euo pipefail",
    `rm -rf ${MOVE_DIR} && mkdir -p ${MOVE_DIR}`,
    "cd \"$HOME\"",
    `find . \\( ${prune} \\) -prune -printf '%P\\0' > ${MOVE_DIR}/left 2>/dev/null || true`,
    `find . \\( ${prune} \\) -prune -o \\( -type f -o -type l \\) -printf '%y\\t%s\\t%P\\0' > ${MOVE_DIR}/all 2>/dev/null || true`,
    `left=$( (cat ${MOVE_DIR}/left; printf '') | du -scb --files0-from=- 2>/dev/null | tail -1 | cut -f1 || echo 0)`,
    `room=$(df -B1 --output=avail ${MOVE_DIR} | tail -1 | tr -d ' '); budget=$(( room > ${ROOM_KEPT_BYTES} ? room - ${ROOM_KEPT_BYTES} : 1 )); freed=0`,
    `python3 - "$HOME" ${MOVE_DIR} '${KEEPER_FILES.join(",")}' "$budget" > ${MOVE_DIR}/counts <<'LATERDOG_LIST'\n${LIST_SCRIPT}LATERDOG_LIST`,
    `if grep -q '^skipped [1-9]' ${MOVE_DIR}/counts; then for c in ${CACHES_CLEARED_WHEN_FULL.map((path) => `"$HOME/${path}"`).join(" ")}; do [ -d "$c" ] && { b=$(du -sb "$c" | cut -f1); rm -rf "$c" && freed=$((freed+b)); }; done; find "$HOME/.config/chromium" -type d \\( -name Cache -o -name 'Code Cache' -o -name GPUCache -o -name ShaderCache -o -name GrShaderCache \\) -prune -exec rm -rf {} + 2>/dev/null || true; room=$(df -B1 --output=avail ${MOVE_DIR} | tail -1 | tr -d ' '); budget=$(( room > ${ROOM_KEPT_BYTES} ? room - ${ROOM_KEPT_BYTES} : 1 )); python3 - "$HOME" ${MOVE_DIR} '${KEEPER_FILES.join(",")}' "$budget" > ${MOVE_DIR}/counts <<'LATERDOG_LIST'\n${LIST_SCRIPT}LATERDOG_LIST\nfi`,
    `[ -s ${MOVE_DIR}/list ] || { echo 'none'; exit 0; }`,
    "profile=$HOME/.config/chromium",
    "sites=$(python3 -c \"import sqlite3,sys,glob\nn=set()\nfor f in glob.glob(sys.argv[1]+'/*/Cookies')+glob.glob(sys.argv[1]+'/*/Network/Cookies'):\n  try:\n    c=sqlite3.connect('file:'+f+'?mode=ro&immutable=1',uri=True)\n    n.update(r[0].lstrip('.') for r in c.execute('select distinct host_key from cookies'))\n  except Exception: pass\nprint(len(n))\" \"$profile\" 2>/dev/null || echo 0)",
    `cli=(); ${cli}; true`,
    `tar -cz --no-recursion --hard-dereference --transform 's,^,${dog}/home/,S' --transform 's,^${dog}/home/\\.config/chromium,${dog}/chromium,S' -C "$HOME" --null -T ${MOVE_DIR}/list | tee >(sha256sum | cut -d' ' -f1 > ${MOVE_DIR}/sum) | (cd ${MOVE_DIR} && split -b ${MOVE_PART_BYTES} -d -a 3 - part.)`,
    `cd ${MOVE_DIR}`,
    "for i in $(seq 1 50); do [ -s sum ] && break; sleep 0.1; done",
    "echo \"sha256 $(cat sum)\"",
    "echo \"bytes $(cat part.* | wc -c)\"",
    "echo \"freed ${freed:-0}\"",
    "cat counts",
    "echo \"leftout ${left:-0}\"",
    "echo \"sites $sites\"",
    "echo \"cli ${cli[*]}\"",
    "ls part.* | tr '\\n' ' '",
  ].join("\n");
}

export function detachedPack(dog: string): string {
  return [
    `rm -rf ${PACK_RUN} && mkdir -p ${PACK_RUN}`,
    `cat > ${PACK_RUN}/pack.sh <<'LATERDOG_PACK'\n${packScript(dog)}\nLATERDOG_PACK`,
    `nohup setsid bash -c 'bash ${PACK_RUN}/pack.sh > ${PACK_RUN}/out 2> ${PACK_RUN}/err; echo $? > ${PACK_RUN}/rc' >/dev/null 2>&1 &`,
    "echo started",
  ].join("\n");
}

export async function runPack(computer: MovableComputer, dog: string, wait: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), limitMs = PACK_LIMIT_MS): Promise<{ ok: true; exitCode: number; stdout: string; stderr: string } | { ok: false; status: number; code: string; message: string }> {
  const begun = await computer.exec({ command: detachedPack(dog), timeoutMs: 60_000 });
  if (!begun.ok) return { ok: false, ...begun.refusal };
  if (begun.value.exitCode !== 0) return { ok: false, status: 502, code: "pack_failed", message: `Packing could not start: ${begun.value.stderr.slice(0, 300)}` };
  const until = Date.now() + limitMs;
  while (Date.now() < until) {
    await wait(PACK_POLL_MS);
    const done = await computer.exec({ command: `cat ${PACK_RUN}/rc 2>/dev/null || true`, timeoutMs: 30_000 });
    if (!done.ok) continue;
    const rc = done.value.stdout.trim();
    if (!/^\d+$/.test(rc)) continue;
    const read = await computer.exec({ command: `cat ${PACK_RUN}/out; printf '\\n<<laterdog-pack-err>>\\n'; tail -c 2000 ${PACK_RUN}/err`, timeoutMs: 60_000 });
    if (!read.ok) return { ok: false, ...read.refusal };
    const [stdout = "", stderr = ""] = read.value.stdout.split("\n<<laterdog-pack-err>>\n");
    return { ok: true, exitCode: Number(rc), stdout: stdout.replace(/\n$/, ""), stderr };
  }
  return { ok: false, status: 504, code: "pack_timeout", message: `Packing the computer's state took longer than ${Math.round(limitMs / 60_000)} minutes.` };
}

export const ARCHIVE_DIR = "/tmp/laterdog-box-archive";
export const ARCHIVE_RUN = "/tmp/laterdog-box-archive-run";
export const ARCHIVE_PARTS_AHEAD = 3;
export const ARCHIVE_HOLD_SECONDS = 30 * 60;
export const ARCHIVE_LIMIT_MS = 3 * 60 * 60_000;
export const ARCHIVE_POLL_MS = 2_000;
const ARCHIVE_PART = /^part\.\d{4}$/;
export const archivePart = (index: number): string => `part.${String(index).padStart(4, "0")}`;

export function archiveScript(dog: string): string {
  const prune = [...LEFT_OUT_DIRS.map((path) => `-path './${path}'`), ...LEFT_OUT_NAMES.map((name) => `-name '${name}'`)].join(" -o ");
  const cli = CLI_LOGINS.map((path) => `[ -e "$HOME/${path}" ] && cli+=("${path}")`).join("; ");
  const hold = [
    `cat > "$FILE.tmp" && mv "$FILE.tmp" "$FILE" && echo "$FILE" >> ${ARCHIVE_DIR}/made || exit 1`,
    "n=0",
    `while [ "$(ls -1 ${ARCHIVE_DIR} | grep -cE '^part\\.[0-9]+$')" -ge ${ARCHIVE_PARTS_AHEAD} ]; do sleep 1; n=$((n+1)); [ "$n" -lt ${ARCHIVE_HOLD_SECONDS} ] || { echo 'the copy stopped taking parts' >&2; exit 1; }; done`,
  ].join("\n");
  return [
    "set -euo pipefail",
    `mkdir -p ${ARCHIVE_DIR} && rm -rf ${ARCHIVE_DIR}/*`,
    "cd \"$HOME\"",
    "as=(); sudo -n true 2>/dev/null && as=(sudo -n)",
    `"\${as[@]}" find . \\( ${prune} \\) -prune -printf '%P\\0' > ${ARCHIVE_DIR}/left 2>/dev/null || true`,
    `"\${as[@]}" find . \\( ${prune} \\) -prune -o \\( -type f -o -type l \\) -printf '%y\\t%s\\t%P\\0' > ${ARCHIVE_DIR}/all 2>/dev/null || true`,
    `left=$( (cat ${ARCHIVE_DIR}/left; printf '') | "\${as[@]}" du -scb --files0-from=- 2>/dev/null | tail -1 | cut -f1 || echo 0)`,
    `"\${as[@]}" python3 - "$HOME" ${ARCHIVE_DIR} '${KEEPER_FILES.join(",")}' 0 > ${ARCHIVE_DIR}/counts <<'LATERDOG_LIST'\n${LIST_SCRIPT}LATERDOG_LIST`,
    `[ -s ${ARCHIVE_DIR}/list ] || { echo 'none'; exit 0; }`,
    "profile=$HOME/.config/chromium",
    "sites=$(python3 -c \"import sqlite3,sys,glob\nn=set()\nfor f in glob.glob(sys.argv[1]+'/*/Cookies')+glob.glob(sys.argv[1]+'/*/Network/Cookies'):\n  try:\n    c=sqlite3.connect('file:'+f+'?mode=ro&immutable=1',uri=True)\n    n.update(r[0].lstrip('.') for r in c.execute('select distinct host_key from cookies'))\n  except Exception: pass\nprint(len(n))\" \"$profile\" 2>/dev/null || echo 0)",
    `cli=(); ${cli}; true`,
    `cat > ${ARCHIVE_DIR}/hold <<'LATERDOG_HOLD'\n${hold}\nLATERDOG_HOLD`,
    `"\${as[@]}" tar -cz --no-recursion --hard-dereference --transform 's,^,${dog}/home/,S' --transform 's,^${dog}/home/\\.config/chromium,${dog}/chromium,S' -C "$HOME" --null -T ${ARCHIVE_DIR}/list | tee >(sha256sum | cut -d' ' -f1 > ${ARCHIVE_DIR}/sum) >(wc -c > ${ARCHIVE_DIR}/size) | (cd ${ARCHIVE_DIR} && split -b ${MOVE_PART_BYTES} -d -a 4 --filter='bash ${ARCHIVE_DIR}/hold' - part.)`,
    `cd ${ARCHIVE_DIR}`,
    "for i in $(seq 1 100); do [ -s sum ] && [ -s size ] && break; sleep 0.1; done",
    "echo \"sha256 $(cat sum)\"",
    "echo \"bytes $(tr -d ' ' < size)\"",
    "cat counts",
    "echo \"leftout ${left:-0}\"",
    "echo \"sites $sites\"",
    "echo \"cli ${cli[*]}\"",
    "tr '\\n' ' ' < made",
  ].join("\n");
}

export const ARCHIVE_ROOM_BYTES = 512 * 1024 * 1024;
export const ARCHIVE_MEMORY_BYTES = 1024 * 1024 * 1024;
export const ARCHIVE_PLACES = [ARCHIVE_DIR, ARCHIVE_RUN] as const;

export function archiveRoom(): string {
  const caches = CACHES_CLEARED_WHEN_FULL.map((path) => `"$HOME/${path}"`).join(" ");
  return [
    `[ -f ${ARCHIVE_RUN}/pid ] && kill -- -"$(cat ${ARCHIVE_RUN}/pid)" 2>/dev/null; true`,
    `rm -rf ${ARCHIVE_PLACES.join(" ")} ${ARCHIVE_PLACES.map((path) => `/dev/shm/${path.split("/").pop()}`).join(" ")}`,
    `room=$(df -B1 --output=avail /tmp | tail -1 | tr -d ' ')`,
    `if [ "\${room:-0}" -lt ${ARCHIVE_ROOM_BYTES} ]; then for c in ${caches}; do rm -rf "$c"; done; find "$HOME/.config/chromium" -type d \\( -name Cache -o -name 'Code Cache' -o -name GPUCache -o -name ShaderCache -o -name GrShaderCache \\) -prune -exec rm -rf {} + 2>/dev/null; true; fi`,
    `memory=$(df -B1 --output=avail /dev/shm 2>/dev/null | tail -1 | tr -d ' ')`,
    `if [ "\${memory:-0}" -gt ${ARCHIVE_MEMORY_BYTES} ]; then ${ARCHIVE_PLACES.map((path) => `mkdir -p /dev/shm/${path.split("/").pop()} && ln -sfn /dev/shm/${path.split("/").pop()} ${path}`).join(" && ")}; else mkdir -p ${ARCHIVE_PLACES.join(" ")}; fi`,
  ].join("\n");
}

export function detachedArchive(dog: string): string {
  return [
    archiveRoom(),
    `cat > ${ARCHIVE_RUN}/archive.sh <<'LATERDOG_ARCHIVE'\n${archiveScript(dog)}\nLATERDOG_ARCHIVE`,
    `nohup setsid bash -c 'echo $$ > ${ARCHIVE_RUN}/pid; bash ${ARCHIVE_RUN}/archive.sh > ${ARCHIVE_RUN}/out 2> ${ARCHIVE_RUN}/err; echo $? > ${ARCHIVE_RUN}/rc' >/dev/null 2>&1 &`,
    "echo started",
  ].join("\n");
}

type Refusal = { ok: false; status: number; code: string; message: string };

export async function runArchive(computer: MovableComputer, dog: string, upload: (index: number, bytes: Uint8Array) => Promise<void>, wait: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), limitMs = ARCHIVE_LIMIT_MS): Promise<{ ok: true; exitCode: number; stdout: string; stderr: string; uploaded: number } | Refusal> {
  const begun = await computer.exec({ command: detachedArchive(dog), timeoutMs: 60_000 });
  if (!begun.ok) return { ok: false, ...begun.refusal };
  if (begun.value.exitCode !== 0) return { ok: false, status: 502, code: "pack_failed", message: `Packing could not start: ${begun.value.stderr.slice(0, 300)}` };
  const until = Date.now() + limitMs;
  let next = 0;
  while (Date.now() < until) {
    const look = await computer.exec({ command: `rc=$(cat ${ARCHIVE_RUN}/rc 2>/dev/null || true); ls -1 ${ARCHIVE_DIR} 2>/dev/null | grep -E '^part\\.[0-9]+$' || true; echo "rc $rc"`, timeoutMs: 30_000 });
    if (!look.ok) { await wait(ARCHIVE_POLL_MS); continue; }
    const lines = look.value.stdout.trim().split("\n");
    const rc = (lines.at(-1) ?? "").replace(/^rc ?/, "").trim();
    const ready = new Set(lines.filter((line) => ARCHIVE_PART.test(line)));
    let took = false;
    while (ready.has(archivePart(next))) {
      const name = archivePart(next);
      const read = await computer.readFile(`${ARCHIVE_DIR}/${name}`);
      if (!read.ok) return { ok: false, ...read.refusal };
      await upload(next, read.value);
      const removed = await computer.exec({ command: `rm -f ${ARCHIVE_DIR}/${name}`, timeoutMs: 30_000 });
      if (!removed.ok) return { ok: false, ...removed.refusal };
      ready.delete(name);
      next += 1;
      took = true;
    }
    if (took) continue;
    if (/^\d+$/.test(rc)) {
      const read = await computer.exec({ command: `cat ${ARCHIVE_RUN}/out; printf '\\n<<laterdog-pack-err>>\\n'; tail -c 2000 ${ARCHIVE_RUN}/err`, timeoutMs: 60_000 });
      if (!read.ok) return { ok: false, ...read.refusal };
      const [stdout = "", stderr = ""] = read.value.stdout.split("\n<<laterdog-pack-err>>\n");
      return { ok: true, exitCode: Number(rc), stdout: stdout.replace(/\n$/, ""), stderr, uploaded: next };
    }
    await wait(ARCHIVE_POLL_MS);
  }
  return { ok: false, status: 504, code: "pack_timeout", message: `Copying the computer's state took longer than ${Math.round(limitMs / 60_000)} minutes.` };
}

export interface Packed { sha256: string; bytes: number; files: number; content: number; links: number; unreadable: number; signins: number; leftOut: number; sites: number; cli: string[]; parts: string[]; skipped: number; skippedBytes: number; freed: number }

export function readPacked(stdout: string): Packed | "none" | null {
  if (stdout.trim() === "none") return "none";
  const line = (name: string) => stdout.split("\n").find((entry) => entry.startsWith(`${name} `))?.slice(name.length + 1).trim() ?? "";
  const count = (name: string) => { const text = line(name); const value = text === "" ? NaN : Number(text); return Number.isSafeInteger(value) && value >= 0 ? value : NaN; };
  const sha256 = line("sha256");
  const bytes = count("bytes");
  const parts = stdout.trim().split("\n").at(-1)!.trim().split(/\s+/).filter((part) => /^part\.\d{3,4}$/.test(part));
  const files = count("files");
  const content = count("content");
  const links = count("links");
  if (!SHA256.test(sha256) || !(bytes > 0) || !parts.length || [files, content, links].some(Number.isNaN)) return null;
  return { sha256, bytes, files, content, links, unreadable: count("unreadable") || 0, signins: count("signins") || 0, leftOut: count("leftout") || 0, sites: Number(line("sites")) || 0, cli: line("cli").split(/\s+/).filter(Boolean), parts, skipped: count("skipped") || 0, skippedBytes: count("skippedbytes") || 0, freed: count("freed") || 0 };
}

export interface TarCount { files: number; content: number; links: number; outside: number }

const octal = (field: Uint8Array): number => {
  if (field[0]! & 0x80) { let value = 0; for (const byte of field.subarray(1)) value = value * 256 + byte; return value; }
  const text = new TextDecoder().decode(field).replace(/\0.*$/s, "").trim();
  return text ? parseInt(text, 8) : 0;
};

export async function countTar(stream: ReadableStream<Uint8Array>, dog: string): Promise<TarCount> {
  const count: TarCount = { files: 0, content: 0, links: 0, outside: 0 };
  const reader = stream.pipeThrough(new DecompressionStream("gzip")).getReader();
  let buffer = new Uint8Array(0);
  let skip = 0;
  let longName: string | null = null;
  let collectLong = 0;
  let longBytes: Uint8Array[] = [];
  const prefix = `${dog}/`;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    const joined = new Uint8Array(buffer.length + value.length);
    joined.set(buffer); joined.set(value, buffer.length);
    buffer = joined;
    let offset = 0;
    for (;;) {
      if (skip > 0) {
        const take = Math.min(skip, buffer.length - offset);
        if (collectLong > 0) { const used = Math.min(take, collectLong); longBytes.push(buffer.slice(offset, offset + used)); collectLong -= used; if (collectLong === 0) longName = new TextDecoder().decode(concat(longBytes)).replace(/\0.*$/s, ""); }
        skip -= take; offset += take;
        if (skip > 0) break;
        continue;
      }
      if (buffer.length - offset < 512) break;
      const header = buffer.subarray(offset, offset + 512);
      offset += 512;
      if (header.every((byte) => byte === 0)) continue;
      const size = octal(header.subarray(124, 136));
      const type = String.fromCharCode(header[156]!);
      const padded = Math.ceil(size / 512) * 512;
      if (type === "L") { collectLong = size; longBytes = []; skip = padded; continue; }
      if (type === "x" || type === "g" || type === "K") { skip = padded; continue; }
      const short = new TextDecoder().decode(header.subarray(0, 100)).replace(/\0.*$/s, "");
      const ustarPrefix = new TextDecoder().decode(header.subarray(345, 500)).replace(/\0.*$/s, "");
      const name = longName ?? (ustarPrefix ? `${ustarPrefix}/${short}` : short);
      longName = null;
      if (!name.startsWith(prefix)) count.outside++;
      if (type === "0" || type === "\0" || type === "7") { count.files++; count.content += size; }
      else if (type === "2") count.links++;
      skip = padded;
    }
    buffer = buffer.slice(offset);
  }
  return count;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) { out.set(part, at); at += part.length; }
  return out;
}

export const moveRecordKey = (person: string, computer: string): string => `box/${person}/moves/${computer}.json`;
export const archiveKey = (person: string, computer: string): string => `box/${person}/archives/${computer}.tgz`;
export const archiveRecordKey = (person: string, computer: string): string => `box/${person}/moves/${computer}.archive.json`;

export interface MoveRecord { dog: string; computer: string; movedAt: string; sha256: string; bytes: number; files: number; content: number; links: number; unreadable: number; signins: number; leftOut: number; sites: number; cliLogins: string[]; stored: TarCount; skipped?: number; skippedBytes?: number; cachesFreed?: number; key?: string }

export type MoveOutcome =
  | ({ ok: true; seconds: number } & MoveRecord)
  | { ok: false; status: number; code: string; message: string };

const failed = (status: number, code: string, message: string): MoveOutcome => ({ ok: false, status, code, message });

export const ARCHIVE_WAKE_MS = 35 * 60_000;

export async function awake(computer: MovableComputer, waitMs: number, patientBoot = false, wait: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms))): Promise<boolean> {
  const until = Date.now() + waitMs;
  let woke = false;
  while (Date.now() < until) {
    const view = await computer.describe();
    if (!view.ok) return false;
    if (view.value.state === "running") return true;
    if (!woke && (view.value.state === "sleeping" || (patientBoot && view.value.state === "error"))) { woke = true; await computer.wake(patientBoot ? { patientBoot } : {}); }
    await wait(3_000);
  }
  return false;
}

async function digest(stream: ReadableStream<Uint8Array>): Promise<string> {
  const hasher = new crypto.DigestStream("SHA-256");
  await stream.pipeTo(hasher);
  return [...new Uint8Array(await hasher.digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function storedMatches(packed: Packed, stored: TarCount): boolean {
  return stored.outside === 0 && stored.files === packed.files && stored.content === packed.content && stored.links === packed.links;
}

export async function moveProfile(input: { computer: MovableComputer; computerId: string; dog: string; person: string; bucket: R2Bucket; wakeMs?: number; wait?: (ms: number) => Promise<void> }): Promise<MoveOutcome> {
  const started = Date.now();
  const copiedBefore = Boolean(await input.bucket.head(moveRecordKey(input.person, input.computerId)));
  if (!(await awake(input.computer, input.wakeMs ?? (copiedBefore ? ARCHIVE_WAKE_MS : 6 * 60_000), copiedBefore))) return failed(503, "computer_asleep", "The dog's computer did not wake.");
  if (copiedBefore) return archiveComputer(input, started);
  const packed = await runPack(input.computer, input.dog, input.wait);
  if (!packed.ok) return failed(packed.status, packed.code, packed.message);
  if (packed.exitCode !== 0) return failed(502, "pack_failed", `Packing the computer's state failed: ${packed.stderr.slice(0, 300)}`);
  const found = readPacked(packed.stdout);
  if (found === "none") return failed(404, "no_profile", "The dog's computer has no files outside caches to move.");
  if (!found) return failed(502, "pack_unreadable", "The packed state could not be read.");
  const key = profileKey(input.person, input.dog);
  const movedAt = new Date().toISOString();
  const upload = await input.bucket.createMultipartUpload(key, { customMetadata: { sha256: found.sha256, savedAt: movedAt, movedAt, from: input.computerId, sites: String(found.sites), files: String(found.files), content: String(found.content) } });
  try {
    const parts: R2UploadedPart[] = [];
    for (const [index, name] of found.parts.entries()) {
      const read = await input.computer.readFile(`${MOVE_DIR}/${name}`);
      if (!read.ok) throw new Error(read.refusal.message);
      parts.push(await upload.uploadPart(index + 1, read.value));
    }
    await upload.complete(parts);
  } catch (error) {
    await upload.abort().catch(() => undefined);
    return failed(502, "copy_failed", `Copying the state failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  const stored = await input.bucket.get(key);
  const [hashed, counted] = stored ? stored.body.tee() : [null, null];
  const [check, tar] = hashed && counted ? await Promise.all([digest(hashed), countTar(counted, input.dog).catch(() => null)]) : ["", null];
  await input.computer.exec({ command: `rm -rf ${MOVE_DIR} ${PACK_RUN}`, timeoutMs: 60_000 }).catch(() => undefined);
  if (check !== found.sha256 || stored?.size !== found.bytes) {
    await input.bucket.delete(key);
    return failed(502, "checksum_mismatch", "The copied state did not match the computer's checksum and was removed.");
  }
  if (!tar || !storedMatches(found, tar)) {
    await input.bucket.delete(key);
    return failed(502, "count_mismatch", `The stored package holds ${tar?.files ?? "?"} files, ${tar?.content ?? "?"} bytes and ${tar?.links ?? "?"} links (${tar?.outside ?? "?"} outside the dog's folder); the computer listed ${found.files} files, ${found.content} bytes and ${found.links} links. It was removed.`);
  }
  const record: MoveRecord = { dog: input.dog, computer: input.computerId, movedAt, sha256: found.sha256, bytes: found.bytes, files: found.files, content: found.content, links: found.links, unreadable: found.unreadable, signins: found.signins, leftOut: found.leftOut, sites: found.sites, cliLogins: found.cli, stored: tar, ...(found.skipped ? { skipped: found.skipped, skippedBytes: found.skippedBytes } : {}), ...(found.freed ? { cachesFreed: found.freed } : {}) };
  await input.bucket.put(moveRecordKey(input.person, input.computerId), JSON.stringify(record), { httpMetadata: { contentType: "application/json" } });
  return { ok: true, ...record, seconds: Math.round((Date.now() - started) / 1000) };
}

async function archiveComputer(input: { computer: MovableComputer; computerId: string; dog: string; person: string; bucket: R2Bucket; wait?: (ms: number) => Promise<void> }, started: number): Promise<MoveOutcome> {
  const key = archiveKey(input.person, input.computerId);
  const upload = await input.bucket.createMultipartUpload(key, { customMetadata: { dog: input.dog, from: input.computerId } });
  const parts: R2UploadedPart[] = [];
  const abandon = async (outcome: MoveOutcome): Promise<MoveOutcome> => { await upload.abort().catch(() => undefined); return outcome; };
  let packed: Awaited<ReturnType<typeof runArchive>>;
  try {
    packed = await runArchive(input.computer, input.dog, async (index, bytes) => { parts.push(await upload.uploadPart(index + 1, bytes)); }, input.wait);
  } catch (error) {
    return abandon(failed(502, "copy_failed", `Copying the state failed: ${error instanceof Error ? error.message : String(error)}`));
  }
  if (!packed.ok) return abandon(failed(packed.status, packed.code, packed.message));
  if (packed.exitCode !== 0) return abandon(failed(502, "pack_failed", `Packing the computer's state failed: ${packed.stderr.slice(0, 300)}`));
  const found = readPacked(packed.stdout);
  if (found === "none") return abandon(failed(404, "no_profile", "The dog's computer has no files outside caches to move."));
  if (!found) return abandon(failed(502, "pack_unreadable", "The packed state could not be read."));
  if (found.parts.length !== packed.uploaded || parts.length !== packed.uploaded) return abandon(failed(502, "copy_failed", `The computer made ${found.parts.length} parts and ${packed.uploaded} were copied.`));
  try {
    await upload.complete(parts);
  } catch (error) {
    return abandon(failed(502, "copy_failed", `Copying the state failed: ${error instanceof Error ? error.message : String(error)}`));
  }
  const stored = await input.bucket.get(key);
  const [hashed, counted] = stored ? stored.body.tee() : [null, null];
  const [check, tar] = hashed && counted ? await Promise.all([digest(hashed), countTar(counted, input.dog).catch(() => null)]) : ["", null];
  await input.computer.exec({ command: `rm -rf ${ARCHIVE_PLACES.join(" ")} ${ARCHIVE_PLACES.map((path) => `/dev/shm/${path.split("/").pop()}`).join(" ")}`, timeoutMs: 60_000 }).catch(() => undefined);
  if (check !== found.sha256 || stored?.size !== found.bytes) {
    await input.bucket.delete(key);
    return failed(502, "checksum_mismatch", "The copied state did not match the computer's checksum and was removed.");
  }
  if (!tar || !storedMatches(found, tar)) {
    await input.bucket.delete(key);
    return failed(502, "count_mismatch", `The stored copy holds ${tar?.files ?? "?"} files, ${tar?.content ?? "?"} bytes and ${tar?.links ?? "?"} links (${tar?.outside ?? "?"} outside the dog's folder); the computer listed ${found.files} files, ${found.content} bytes and ${found.links} links. It was removed.`);
  }
  const record: MoveRecord = { dog: input.dog, computer: input.computerId, movedAt: new Date().toISOString(), sha256: found.sha256, bytes: found.bytes, files: found.files, content: found.content, links: found.links, unreadable: found.unreadable, signins: found.signins, leftOut: found.leftOut, sites: found.sites, cliLogins: found.cli, stored: tar, key };
  await input.bucket.put(archiveRecordKey(input.person, input.computerId), JSON.stringify(record), { httpMetadata: { contentType: "application/json" } });
  return { ok: true, ...record, seconds: Math.round((Date.now() - started) / 1000) };
}

export async function moveRecords(bucket: R2Bucket, person: string): Promise<MoveRecord[]> {
  const records: MoveRecord[] = [];
  let cursor: string | undefined;
  do {
    const listed = await bucket.list({ prefix: `box/${person}/moves/`, ...(cursor ? { cursor } : {}) });
    for (const object of listed.objects) {
      const body = await bucket.get(object.key);
      if (body) records.push(await body.json<MoveRecord>());
    }
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);
  return records;
}

export const RETIRE_AFTER_QUIET_DAYS = 14;
export const MOVE_SETTLE_MS = 5 * 60_000;

export interface RetirementRow {
  computer: string;
  name: string;
  dog: string | null;
  state: string;
  lastActiveAt: string;
  movedAt: string | null;
  copied: { files: number; bytes: number; storedFiles: number; storedBytes: number; links: number; unreadable: number; signinsLeftWithKeeper: number; cacheBytesLeftOut: number; sha256: string } | null;
  copiedComplete: boolean;
  package: StoredPackage | null;
  untouchedSinceMove: boolean;
  retirable: boolean;
  reason: string;
  quietSince: string | null;
  retirableFrom: string | null;
}

export interface StoredPackage { key: string; bytes: number | null; sha256: string | null; matches: boolean }

export function latestMoves(records: MoveRecord[]): Map<string, MoveRecord> {
  const latest = new Map<string, MoveRecord>();
  for (const record of records) {
    const known = latest.get(record.computer);
    if (!known || Date.parse(record.movedAt) > Date.parse(known.movedAt)) latest.set(record.computer, record);
  }
  return latest;
}

export async function storedPackages(bucket: R2Bucket, person: string, records: MoveRecord[]): Promise<Map<string, StoredPackage>> {
  const found = new Map<string, StoredPackage>();
  for (const record of latestMoves(records).values()) {
    const key = record.key ?? profileKey(person, record.dog);
    const head = await bucket.head(key);
    const sha256 = head?.customMetadata?.sha256 ?? null;
    found.set(record.computer, { key, bytes: head?.size ?? null, sha256, matches: Boolean(head) && head!.size === record.bytes && (record.key ? true : sha256 === record.sha256) });
  }
  return found;
}

export function retirementCheck(views: ComputerView[], records: MoveRecord[], now = Date.now(), packages: Map<string, StoredPackage> = new Map()): RetirementRow[] {
  const latest = latestMoves(records);
  return views.map((view) => {
    const moved = latest.get(view.id);
    const base = { computer: view.id, name: view.name, dog: moved?.dog ?? null, state: view.state, lastActiveAt: view.lastActiveAt, movedAt: moved?.movedAt ?? null, quietSince: null as string | null, retirableFrom: null as string | null, package: packages.get(view.id) ?? null };
    if (!moved) return { ...base, copied: null, copiedComplete: false, untouchedSinceMove: false, retirable: false, reason: "Its state has not been moved to the box." };
    const copied = { files: moved.files, bytes: moved.content, storedFiles: moved.stored.files, storedBytes: moved.stored.content, links: moved.links, unreadable: moved.unreadable, signinsLeftWithKeeper: moved.signins, cacheBytesLeftOut: moved.leftOut, sha256: moved.sha256 };
    const copiedComplete = moved.unreadable === 0 && !moved.skipped && moved.stored.outside === 0 && moved.stored.files === moved.files && moved.stored.content === moved.content;
    const movedAt = Date.parse(moved.movedAt);
    const lastActive = Date.parse(view.lastActiveAt);
    const woke = Number.isFinite(lastActive) && lastActive > movedAt + MOVE_SETTLE_MS;
    const untouchedSinceMove = view.state === "sleeping" && !woke;
    const quietSince = Math.max(movedAt, Number.isFinite(lastActive) ? lastActive : movedAt);
    const from = quietSince + RETIRE_AFTER_QUIET_DAYS * DAY_MS;
    const row = { ...base, copied, copiedComplete, untouchedSinceMove, quietSince: new Date(quietSince).toISOString(), retirableFrom: new Date(from).toISOString() };
    if (!copiedComplete) return { ...row, retirable: false, reason: moved.skipped ? `${moved.skipped} of its files (${Math.round((moved.skippedBytes ?? 0) / 1048576)} MB) did not fit on its full disk to be packed, so they stay only on the computer.` : moved.unreadable ? `${moved.unreadable} of its files could not be read, so they were not copied.` : "The stored copy does not match the computer's file list." };
    if (view.state !== "sleeping") return { ...row, retirable: false, reason: `It is ${view.state}, not asleep.` };
    if (woke) return { ...row, retirable: false, reason: "It woke after its state was moved; move it again first." };
    if (now < from) return { ...row, retirable: false, reason: `It has to stay asleep until ${new Date(from).toISOString().slice(0, 10)}.` };
    return { ...row, retirable: true, reason: `Asleep for ${RETIRE_AFTER_QUIET_DAYS}+ days since its state moved; its package stays in storage.` };
  });
}
