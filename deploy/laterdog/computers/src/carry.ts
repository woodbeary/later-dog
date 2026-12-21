import {
  BROWSER_RECLAIM_NAMES,
  BROWSER_SERVICE_WORKER_CACHE_DIRS,
  DISPOSABLE_DIR_NAMES,
  DISPOSABLE_KEEP_MARKER,
  HOME_CACHE_DIRS,
  PROJECT_CACHE_DIRS,
} from "./box-disposable";

export const CARRY_PART_BYTES = 1024 * 1024;
export const CARRY_MAX_BYTES = 1024 * 1024 * 1024;
export const CARRY_TIMEOUT_MS = 10 * 60_000;
export const CARRY_HOME = "/home/dog";
export const PRE_SLEEP_TRIM_TIMEOUT_MS = 15_000;
export const PRE_SLEEP_TRIM_PRESSURE_PERCENT = 75;

const RUST_PRESSURE_SUBPATHS: readonly string[] = ["debug", "release/incremental", "doc"];
const ALWAYS_PROJECT_CACHE_DIRS: readonly string[] = PROJECT_CACHE_DIRS.filter((dir) => !dir.startsWith("target/"));

const shellQuote = (value: string): string => `'${value.replace(/'/g, "'\\''")}'`;

const CARRY_EXCLUDES: readonly string[] = [
  "./.cache",
  "./.config/chromium/Singleton*",
  ...BROWSER_RECLAIM_NAMES.flatMap((name) => [`./.config/chromium/${name}`, `./.config/chromium/*/${name}`]),
];

export function carryPackScript(home: string = CARRY_HOME): string {
  return `tar -C ${shellQuote(home)} ${CARRY_EXCLUDES.map((pattern) => `--exclude='${pattern}'`).join(" ")} --warning=no-file-changed --ignore-failed-read -czf - .; code=$?; [ "$code" -le 1 ] || exit "$code"`;
}

export const PACK_SCRIPT = carryPackScript();
export const UNPACK_SCRIPT = `tar -C ${CARRY_HOME} -xzpf -`;

const PYTHON_PRE_SLEEP_TRIM = `import os, stat, sys

home = sys.argv[1]
pressure_percent = float(sys.argv[2])

KEEP_MARKER = ${JSON.stringify(DISPOSABLE_KEEP_MARKER)}
HOME_CACHES = tuple(${JSON.stringify(HOME_CACHE_DIRS)})
PROJECT_CACHES = tuple(${JSON.stringify(ALWAYS_PROJECT_CACHE_DIRS)})
DISPOSABLE_DIRS = set(${JSON.stringify(DISPOSABLE_DIR_NAMES)})
BROWSER_CACHE_NAMES = set(${JSON.stringify(BROWSER_RECLAIM_NAMES)})
BROWSER_SW_DIRS = tuple(${JSON.stringify(BROWSER_SERVICE_WORKER_CACHE_DIRS)})
RUST_SUBPATHS = tuple(${JSON.stringify(RUST_PRESSURE_SUBPATHS)})

def safe_lstat(path):
    try:
        return os.lstat(path)
    except OSError:
        return None

def has_keep(path):
    return os.path.exists(os.path.join(path, KEEP_MARKER))

def disk_stat(root):
    try:
        st = os.statvfs(root)
        total = st.f_frsize * st.f_blocks
        used = st.f_frsize * max(0, st.f_blocks - st.f_bfree)
        return used, total
    except OSError:
        return None, None

def resolve_safe_subpath(base, rel):
    cur = base
    if has_keep(cur):
        return None
    for part in rel.split("/"):
        if not part:
            continue
        cur = os.path.join(cur, part)
        st = safe_lstat(cur)
        if st is None or not stat.S_ISDIR(st.st_mode) or has_keep(cur):
            return None
    return cur

def rm_tree_honoring_keep(path, remove_root=True):
    st = safe_lstat(path)
    if st is None or stat.S_ISLNK(st.st_mode):
        return 0, False
    if not stat.S_ISDIR(st.st_mode):
        try:
            os.unlink(path)
            return st.st_size if stat.S_ISREG(st.st_mode) else 0, False
        except OSError:
            return 0, True
    if has_keep(path):
        return 0, True
    freed = 0
    kept_any = False
    try:
        entries = list(os.scandir(path))
    except OSError:
        return 0, True
    for entry in entries:
        est = safe_lstat(entry.path)
        if est is None:
            continue
        if stat.S_ISLNK(est.st_mode):
            try:
                os.unlink(entry.path)
            except OSError:
                kept_any = True
        elif stat.S_ISDIR(est.st_mode):
            sub_freed, sub_kept = rm_tree_honoring_keep(entry.path, remove_root=True)
            freed += sub_freed
            if sub_kept:
                kept_any = True
        else:
            try:
                os.unlink(entry.path)
                if stat.S_ISREG(est.st_mode):
                    freed += est.st_size
            except OSError:
                kept_any = True
    if remove_root and not kept_any:
        try:
            os.rmdir(path)
        except OSError:
            kept_any = True
    return freed, kept_any

def clean_browser(base, max_depth=3):
    st = safe_lstat(base)
    if st is None or not stat.S_ISDIR(st.st_mode) or has_keep(base):
        return 0
    freed = 0
    stack = [(base, 0)]
    while stack:
        cur, depth = stack.pop()
        if has_keep(cur):
            continue
        for sw_rel in BROWSER_SW_DIRS:
            sw_target = resolve_safe_subpath(cur, sw_rel)
            if sw_target is not None:
                got, _ = rm_tree_honoring_keep(sw_target, remove_root=False)
                freed += got
        try:
            entries = list(os.scandir(cur))
        except OSError:
            continue
        for entry in entries:
            try:
                if entry.is_symlink() or not entry.is_dir(follow_symlinks=False):
                    continue
            except OSError:
                continue
            if entry.name in BROWSER_CACHE_NAMES:
                got, _ = rm_tree_honoring_keep(entry.path, remove_root=False)
                freed += got
            elif depth < max_depth:
                stack.append((entry.path, depth + 1))
    return freed

def clean_projects(base, max_depth=6):
    st = safe_lstat(base)
    if st is None or not stat.S_ISDIR(st.st_mode) or has_keep(base):
        return 0
    project_tails = {}
    for rel in PROJECT_CACHES:
        head, _, tail = rel.partition("/")
        if head and tail:
            project_tails.setdefault(head, []).append(tail)
    freed = 0
    stack = [(base, 0)]
    while stack:
        cur, depth = stack.pop()
        if has_keep(cur):
            continue
        try:
            entries = list(os.scandir(cur))
        except OSError:
            continue
        for entry in entries:
            try:
                if entry.is_symlink() or not entry.is_dir(follow_symlinks=False):
                    continue
            except OSError:
                continue
            name = entry.name
            if name in (".git", ".venv"):
                continue
            if name in DISPOSABLE_DIRS:
                got, _ = rm_tree_honoring_keep(entry.path, remove_root=True)
                freed += got
                continue
            if name in project_tails:
                if not has_keep(entry.path):
                    for tail in project_tails[name]:
                        target = resolve_safe_subpath(entry.path, tail)
                        if target is not None:
                            got, _ = rm_tree_honoring_keep(target, remove_root=True)
                            freed += got
                continue
            if depth < max_depth:
                stack.append((entry.path, depth + 1))
    return freed

def clean_rust_targets(base, max_depth=6):
    st = safe_lstat(base)
    if st is None or not stat.S_ISDIR(st.st_mode) or has_keep(base):
        return 0
    freed = 0
    stack = [(base, 0)]
    while stack:
        cur, depth = stack.pop()
        if has_keep(cur):
            continue
        try:
            entries = list(os.scandir(cur))
        except OSError:
            continue
        for entry in entries:
            try:
                if entry.is_symlink() or not entry.is_dir(follow_symlinks=False):
                    continue
            except OSError:
                continue
            name = entry.name
            if name in (".git", ".venv", "node_modules"):
                continue
            if name == "target" and os.path.isfile(os.path.join(entry.path, "CACHEDIR.TAG")):
                if not has_keep(entry.path):
                    for rel in RUST_SUBPATHS:
                        target = resolve_safe_subpath(entry.path, rel)
                        if target is not None:
                            got, _ = rm_tree_honoring_keep(target, remove_root=True)
                            freed += got
                continue
            if depth < max_depth:
                stack.append((entry.path, depth + 1))
    return freed

stat_root = home if os.path.isdir(home) else "/"
used_before, total_bytes = disk_stat(stat_root)
caches_bytes = 0
rust_bytes = 0
trimmed_rust = False

if os.path.isdir(home) and not os.path.islink(home) and not has_keep(home):
    for rel in HOME_CACHES:
        target = resolve_safe_subpath(home, rel)
        if target is not None:
            got, _ = rm_tree_honoring_keep(target, remove_root=True)
            caches_bytes += got
    caches_bytes += clean_projects(home)
    caches_bytes += clean_browser(os.path.join(home, ".config", "chromium"))

used_mid, total_mid = disk_stat(stat_root)
mid_total = total_mid or total_bytes
mid_pct = (used_mid * 100.0 / mid_total) if (used_mid is not None and mid_total) else 0.0

if mid_pct >= pressure_percent and os.path.isdir(home) and not os.path.islink(home):
    trimmed_rust = True
    rust_bytes += clean_rust_targets(home)

used_after, total_after = disk_stat(stat_root)
final_total = total_after or total_bytes
reclaimed = caches_bytes + rust_bytes
print(f"caches_bytes={caches_bytes}")
print(f"rust_bytes={rust_bytes}")
print(f"reclaimed_bytes={reclaimed}")
print(f"trimmed_rust={1 if trimmed_rust else 0}")
if used_before is not None:
    print(f"used_before={used_before}")
if used_after is not None:
    print(f"used_after={used_after}")
if final_total is not None:
    print(f"total_bytes={final_total}")
if used_after is not None and final_total:
    print(f"used_percent={int(round((used_after * 100.0) / final_total))}")
`;

export interface PreSleepTrimOptions {
  home?: string;
  pressurePercent?: number;
}

export function preSleepTrimScript(options: PreSleepTrimOptions = {}): string {
  const home = options.home ?? CARRY_HOME;
  const pressurePercent = String(Math.max(0, Math.min(101, Math.round(options.pressurePercent ?? PRE_SLEEP_TRIM_PRESSURE_PERCENT))));
  return `exec python3 -I -c ${shellQuote(PYTHON_PRE_SLEEP_TRIM)} ${shellQuote(home)} ${shellQuote(pressurePercent)}`;
}

export const PRE_SLEEP_TRIM_SCRIPT = preSleepTrimScript();

export interface PreSleepTrimReport {
  cachesBytes: number;
  rustBytes: number;
  reclaimedBytes: number;
  trimmedRust: boolean;
  usedBefore?: number;
  usedAfter?: number;
  totalBytes?: number;
  usedPercent?: number;
}

export function parsePreSleepTrim(out: string): PreSleepTrimReport | null {
  const values: Record<string, string> = {};
  for (const line of out.split("\n")) {
    const eq = line.indexOf("=");
    if (eq > 0) values[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  const num = (key: string): number | undefined => {
    const raw = values[key];
    if (raw === undefined || !/^\d+$/.test(raw)) return undefined;
    const parsed = Number(raw);
    return Number.isSafeInteger(parsed) ? parsed : undefined;
  };
  const cachesBytes = num("caches_bytes");
  const rustBytes = num("rust_bytes");
  const rawReclaimed = num("reclaimed_bytes");
  if (cachesBytes === undefined && rustBytes === undefined && rawReclaimed === undefined) return null;
  const caches = cachesBytes ?? 0;
  const rust = rustBytes ?? 0;
  const reclaimedBytes = rawReclaimed ?? caches + rust;
  const usedBefore = num("used_before");
  const usedAfter = num("used_after");
  const totalBytes = num("total_bytes");
  const usedPercent = num("used_percent");
  return {
    cachesBytes: caches,
    rustBytes: rust,
    reclaimedBytes,
    trimmedRust: values.trimmed_rust === "1",
    ...(usedBefore === undefined ? {} : { usedBefore }),
    ...(usedAfter === undefined ? {} : { usedAfter }),
    ...(totalBytes === undefined ? {} : { totalBytes }),
    ...(usedPercent === undefined ? {} : { usedPercent }),
  };
}

const formatBytes = (bytes: number): string => (bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : `${Math.round(bytes / 1024 ** 2)} MB`);

export function formatPreSleepTrimLine(id: string, report: PreSleepTrimReport): string {
  const detail = report.reclaimedBytes > 0
    ? ` (caches ${formatBytes(report.cachesBytes)}${report.trimmedRust ? `, rust ${formatBytes(report.rustBytes)}` : ""})`
    : "";
  const disk = report.usedAfter !== undefined && report.totalBytes
    ? `; disk holds ${(report.usedAfter / 1024 ** 3).toFixed(1)} of ${(report.totalBytes / 1024 ** 3).toFixed(1)} GB${report.usedPercent === undefined ? "" : ` (${report.usedPercent}%)`}`
    : "";
  return `laterdog computers: ${id} pre-sleep trim reclaimed ${formatBytes(report.reclaimedBytes)}${detail}${disk}`;
}

export interface Carry {
  parts: number;
  bytes: number;
  from?: { id: string; size: number; name?: string };
}

export const carryPartKey = (index: number) => `carry:${index}`;

export type Stored = { ok: true; parts: number; bytes: number } | { ok: false; tooLarge: true; parts: number };

export async function storeParts(stream: ReadableStream<Uint8Array> | null, put: (key: string, part: Uint8Array) => void, limit = CARRY_MAX_BYTES): Promise<Stored> {
  if (!stream) return { ok: true, parts: 0, bytes: 0 };
  const reader = stream.getReader();
  let pending = new Uint8Array(CARRY_PART_BYTES);
  let filled = 0;
  let parts = 0;
  let bytes = 0;
  const flush = () => {
    if (filled === 0) return;
    put(carryPartKey(parts), pending.slice(0, filled));
    parts += 1;
    filled = 0;
    pending = new Uint8Array(CARRY_PART_BYTES);
  };
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > limit) {
      await reader.cancel().catch(() => {});
      return { ok: false, tooLarge: true, parts };
    }
    let offset = 0;
    while (offset < value.byteLength) {
      const take = Math.min(CARRY_PART_BYTES - filled, value.byteLength - offset);
      pending.set(value.subarray(offset, offset + take), filled);
      filled += take;
      offset += take;
      if (filled === CARRY_PART_BYTES) flush();
    }
  }
  flush();
  return { ok: true, parts, bytes };
}

export function partsStream(parts: number, get: (key: string) => Uint8Array | undefined): ReadableStream<Uint8Array> {
  let next = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (next >= parts) {
        controller.close();
        return;
      }
      const part = get(carryPartKey(next));
      next += 1;
      if (!part) {
        controller.error(new Error(`Part ${next - 1} of the carried files is missing.`));
        return;
      }
      controller.enqueue(part);
    },
  });
}
