import {
  BROWSER_RECLAIM_NAMES,
  BROWSER_SERVICE_WORKER_CACHE_DIRS,
  DISPOSABLE_DIR_NAMES,
  DISPOSABLE_KEEP_MARKER,
  HOME_CACHE_DIRS,
  PACK_EXCLUDE_PATTERNS,
  PACK_TRANSIENT_EXCLUDES,
  PROJECT_CACHE_DIRS,
} from "./box-disposable";

export const CARRY_PART_BYTES = 1024 * 1024;
export const CARRY_MAX_BYTES = 1024 * 1024 * 1024;
export const CARRY_TIMEOUT_MS = 10 * 60_000;
export const CARRY_HOME = "/home/dog";
export const PRE_SLEEP_TRIM_TIMEOUT_MS = 15_000;
export const PRE_SLEEP_TRIM_TMP_MAX_AGE_S = 3600;
export const PRE_SLEEP_TRIM_PRESSURE_PERCENT = 75;

export const CARRY_THIN_EXTRA_EXCLUDES: readonly string[] = [
  ".cache",
  ".laterdog-engine/cli",
  "node_modules",
  "target/debug",
  ".venv",
];

const unprefixed = (pattern: string) => (pattern.startsWith("home/") ? pattern.slice("home/".length) : pattern);
const hasGlob = (pattern: string) => /[*?[]/.test(pattern);

export const CARRY_EXCLUDE_PATTERNS: readonly string[] = [
  ...new Set([...PACK_EXCLUDE_PATTERNS.map(unprefixed), ...CARRY_THIN_EXTRA_EXCLUDES]),
];

const UNPREFIXED_PACK_SET = new Set(PACK_EXCLUDE_PATTERNS.filter((pattern) => !pattern.startsWith("home/")));
const TRANSIENT_SET = new Set(PACK_TRANSIENT_EXCLUDES);

const CARRY_HOME_ANCHORED = [
  ...new Set([
    ...PACK_EXCLUDE_PATTERNS
      .filter((pattern) => pattern.startsWith("home/"))
      .map(unprefixed)
      .filter((pattern) => !UNPREFIXED_PACK_SET.has(pattern)),
    ".laterdog-engine/cli",
  ]),
];

const CARRY_TRANSIENT_GLOBS = [...new Set(PACK_EXCLUDE_PATTERNS.filter(hasGlob))];

const CARRY_TRANSIENT_NAMES = [
  ...new Set(
    PACK_EXCLUDE_PATTERNS.filter((pattern) => !pattern.startsWith("home/") && !pattern.includes("/") && !hasGlob(pattern) && TRANSIENT_SET.has(pattern) && pattern.startsWith(".")),
  ),
];

const CARRY_TRANSIENT_NAME_SET = new Set(CARRY_TRANSIENT_NAMES);

const CARRY_TREE_DIR_NAMES = [
  ...new Set([
    ...PACK_EXCLUDE_PATTERNS.filter((pattern) => !pattern.startsWith("home/") && !pattern.includes("/") && !hasGlob(pattern) && !CARRY_TRANSIENT_NAME_SET.has(pattern)),
    "node_modules",
    ".venv",
  ]),
];

const CARRY_TREE_SUBPATHS = [
  ...new Set([
    ...PACK_EXCLUDE_PATTERNS.filter((pattern) => !pattern.startsWith("home/") && pattern.includes("/") && !hasGlob(pattern)),
    "target/debug",
  ]),
];

const RUST_PRESSURE_SUBPATHS: readonly string[] = ["debug", "release/incremental", "doc"];
const ALWAYS_PROJECT_CACHE_DIRS: readonly string[] = PROJECT_CACHE_DIRS.filter((dir) => !dir.startsWith("target/"));

const shellQuote = (value: string): string => `'${value.replace(/'/g, "'\\''")}'`;

const PYTHON_CARRY_PACK = `import fnmatch, os, subprocess, sys, tempfile

home = sys.argv[1]
KEEP_MARKER = ${JSON.stringify(DISPOSABLE_KEEP_MARKER)}
HOME_ANCHORED = set(${JSON.stringify(CARRY_HOME_ANCHORED)})
TREE_DIR_NAMES = set(${JSON.stringify(CARRY_TREE_DIR_NAMES)})
TREE_SUBPATHS = tuple(${JSON.stringify(CARRY_TREE_SUBPATHS)})
TRANSIENT_GLOBS = tuple(${JSON.stringify(CARRY_TRANSIENT_GLOBS)})
TRANSIENT_NAMES = set(${JSON.stringify(CARRY_TRANSIENT_NAMES)})

def has_keep(path):
    return os.path.exists(os.path.join(path, KEEP_MARKER))

def is_transient_name(name):
    if name in TRANSIENT_NAMES:
        return True
    for pattern in TRANSIENT_GLOBS:
        if fnmatch.fnmatchcase(name, pattern):
            return True
    return False

def matches_tree_subpath(rel):
    for sub in TREE_SUBPATHS:
        if rel == sub or rel.endswith("/" + sub):
            return True
    return False

excludes = []

def collect_cache_dir(cache_path):
    if has_keep(cache_path):
        return
    try:
        entries = list(os.scandir(cache_path))
    except OSError:
        return
    for entry in entries:
        child_rel = ".cache/" + entry.name
        try:
            is_dir = not entry.is_symlink() and entry.is_dir(follow_symlinks=False)
        except OSError:
            is_dir = False
        if is_dir and has_keep(entry.path):
            continue
        excludes.append("./" + child_rel)

if os.path.isdir(home):
    root_kept = has_keep(home)
    stack = [(home, "")]
    while stack:
        cur, rel = stack.pop()
        if rel and has_keep(cur):
            continue
        try:
            entries = list(os.scandir(cur))
        except OSError:
            continue
        for entry in entries:
            name = entry.name
            entry_rel = name if not rel else rel + "/" + name
            if is_transient_name(name):
                excludes.append("./" + entry_rel)
                continue
            if root_kept:
                try:
                    if not entry.is_symlink() and entry.is_dir(follow_symlinks=False) and name != ".git":
                        stack.append((entry.path, entry_rel))
                except OSError:
                    pass
                continue
            try:
                is_link = entry.is_symlink()
                is_dir = not is_link and entry.is_dir(follow_symlinks=False)
            except OSError:
                continue
            if not is_dir:
                if entry_rel in HOME_ANCHORED:
                    excludes.append("./" + entry_rel)
                continue
            if name == ".git":
                lock_path = os.path.join(entry.path, "laterdog-installed-lock")
                if os.path.lexists(lock_path) and not has_keep(entry.path):
                    excludes.append("./" + entry_rel + "/laterdog-installed-lock")
                continue
            if entry_rel == ".cache":
                collect_cache_dir(entry.path)
                continue
            if has_keep(entry.path):
                continue
            if entry_rel in HOME_ANCHORED or name in TREE_DIR_NAMES or matches_tree_subpath(entry_rel):
                excludes.append("./" + entry_rel)
                continue
            stack.append((entry.path, entry_rel))

ver = subprocess.run(["tar", "--version"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
is_gnu = ver.returncode == 0 and b"GNU tar" in ver.stdout

def escape_glob(path):
    return "".join("\\\\" + ch if ch in "*?[]\\\\" else ch for ch in path)

excl_path = None
try:
    cmd = ["tar", "-C", home]
    if excludes:
        with tempfile.NamedTemporaryFile("w", prefix="laterdog-carry-excl-", delete=False) as tf:
            excl_path = tf.name
            for item in excludes:
                if "\\n" in item:
                    continue
                tf.write((item if is_gnu else escape_glob(item)) + "\\n")
        if is_gnu:
            cmd.extend(["--no-wildcards", "--exclude-from=" + excl_path])
        else:
            cmd.extend(["-X", excl_path])
    if is_gnu:
        cmd.extend(["--warning=no-file-changed", "--ignore-failed-read"])
    cmd.extend(["-czf", "-", "."])
    proc = subprocess.run(cmd)
finally:
    if excl_path:
        try:
            os.unlink(excl_path)
        except OSError:
            pass

code = proc.returncode
sys.exit(0 if code in (0, 1) else (code if code > 0 else 128 - code))
`;

export function carryPackScript(home: string = CARRY_HOME): string {
  return `exec python3 -I -c ${shellQuote(PYTHON_CARRY_PACK)} ${shellQuote(home)}`;
}

export const PACK_SCRIPT = carryPackScript(CARRY_HOME);
export const UNPACK_SCRIPT = `tar -C ${CARRY_HOME} -xzpf -`;

const PYTHON_PRE_SLEEP_TRIM = `import os, stat, sys, time

home = sys.argv[1]
tmp_dir = sys.argv[2]
tmp_max_age = float(sys.argv[3])
pressure_percent = float(sys.argv[4])

KEEP_MARKER = ${JSON.stringify(DISPOSABLE_KEEP_MARKER)}
HOME_CACHES = tuple(${JSON.stringify(HOME_CACHE_DIRS)})
PROJECT_CACHES = tuple(${JSON.stringify(ALWAYS_PROJECT_CACHE_DIRS)})
DISPOSABLE_DIRS = set(${JSON.stringify(DISPOSABLE_DIR_NAMES)})
BROWSER_CACHE_NAMES = set(${JSON.stringify(BROWSER_RECLAIM_NAMES)})
BROWSER_SW_DIRS = tuple(${JSON.stringify(BROWSER_SERVICE_WORKER_CACHE_DIRS)})
RUST_SUBPATHS = tuple(${JSON.stringify(RUST_PRESSURE_SUBPATHS)})
SYSTEM_TMP_SKIP_NAMES = {".X11-unix", ".ICE-unix", ".XIM-unix", ".font-unix", ".Test-unix"}
SYSTEM_TMP_SKIP_PREFIXES = ("dbus-", "laterdog", ".laterdog", ".X", "systemd-private-", "ssh-", "tmux-", "pulse-")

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

def is_protected_tmp(name):
    return name in SYSTEM_TMP_SKIP_NAMES or any(name.startswith(prefix) for prefix in SYSTEM_TMP_SKIP_PREFIXES)

def rm_stale_tmp_tree(root, cutoff, remove_root=True):
    st = safe_lstat(root)
    if st is None or not stat.S_ISDIR(st.st_mode):
        return 0
    root_mtime = st.st_mtime
    freed = 0
    dirs_to_prune = []
    for cur, dirs, files in os.walk(root, topdown=True, followlinks=False):
        kept_dirs = []
        for name in dirs:
            if is_protected_tmp(name):
                continue
            p = os.path.join(cur, name)
            dst = safe_lstat(p)
            if dst is not None and stat.S_ISDIR(dst.st_mode):
                kept_dirs.append(name)
                dirs_to_prune.append(p)
        dirs[:] = kept_dirs
        for name in files:
            if is_protected_tmp(name):
                continue
            p = os.path.join(cur, name)
            fst = safe_lstat(p)
            if fst is None or not stat.S_ISREG(fst.st_mode):
                continue
            if fst.st_mtime <= cutoff:
                try:
                    os.unlink(p)
                    freed += fst.st_size
                except OSError:
                    pass
    for p in reversed(dirs_to_prune):
        try:
            os.rmdir(p)
        except OSError:
            pass
    if remove_root and root_mtime <= cutoff:
        try:
            os.rmdir(root)
        except OSError:
            pass
    return freed

def clean_tmp(root, cutoff):
    st = safe_lstat(root)
    if st is None or not stat.S_ISDIR(st.st_mode):
        return 0
    freed = 0
    try:
        entries = list(os.scandir(root))
    except OSError:
        return 0
    for entry in entries:
        if is_protected_tmp(entry.name):
            continue
        est = safe_lstat(entry.path)
        if est is None:
            continue
        if stat.S_ISREG(est.st_mode):
            if est.st_mtime <= cutoff:
                try:
                    os.unlink(entry.path)
                    freed += est.st_size
                except OSError:
                    pass
        elif stat.S_ISDIR(est.st_mode):
            freed += rm_stale_tmp_tree(entry.path, cutoff, remove_root=True)
    return freed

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
            if name == "target":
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
tmp_bytes = 0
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

tmp_bytes += clean_tmp(tmp_dir, time.time() - tmp_max_age)

used_mid, total_mid = disk_stat(stat_root)
mid_total = total_mid or total_bytes
mid_pct = (used_mid * 100.0 / mid_total) if (used_mid is not None and mid_total) else 0.0

if mid_pct >= pressure_percent and os.path.isdir(home) and not os.path.islink(home):
    trimmed_rust = True
    rust_bytes += clean_rust_targets(home)

used_after, total_after = disk_stat(stat_root)
final_total = total_after or total_bytes
reclaimed = caches_bytes + tmp_bytes + rust_bytes
print(f"caches_bytes={caches_bytes}")
print(f"tmp_bytes={tmp_bytes}")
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
  tmpDir?: string;
  tmpMaxAgeS?: number;
  pressurePercent?: number;
}

export function preSleepTrimScript(options: PreSleepTrimOptions = {}): string {
  const home = options.home ?? CARRY_HOME;
  const tmpDir = options.tmpDir ?? "/tmp";
  const tmpMaxAgeS = String(Math.max(0, Math.round(options.tmpMaxAgeS ?? PRE_SLEEP_TRIM_TMP_MAX_AGE_S)));
  const pressurePercent = String(Math.max(0, Math.min(101, Math.round(options.pressurePercent ?? PRE_SLEEP_TRIM_PRESSURE_PERCENT))));
  return `exec python3 -I -c ${shellQuote(PYTHON_PRE_SLEEP_TRIM)} ${shellQuote(home)} ${shellQuote(tmpDir)} ${shellQuote(tmpMaxAgeS)} ${shellQuote(pressurePercent)}`;
}

export const PRE_SLEEP_TRIM_SCRIPT = preSleepTrimScript();

export interface PreSleepTrimReport {
  cachesBytes: number;
  tmpBytes: number;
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
  const tmpBytes = num("tmp_bytes");
  const rustBytes = num("rust_bytes");
  const rawReclaimed = num("reclaimed_bytes");
  if (cachesBytes === undefined && tmpBytes === undefined && rustBytes === undefined && rawReclaimed === undefined) return null;
  const caches = cachesBytes ?? 0;
  const tmp = tmpBytes ?? 0;
  const rust = rustBytes ?? 0;
  const reclaimedBytes = rawReclaimed ?? caches + tmp + rust;
  const usedBefore = num("used_before");
  const usedAfter = num("used_after");
  const totalBytes = num("total_bytes");
  const usedPercent = num("used_percent");
  return {
    cachesBytes: caches,
    tmpBytes: tmp,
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
    ? ` (caches ${formatBytes(report.cachesBytes)}, tmp ${formatBytes(report.tmpBytes)}${report.trimmedRust ? `, rust ${formatBytes(report.rustBytes)}` : ""})`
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
