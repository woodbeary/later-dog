import { BOX_PROFILES, PLACE_LOCKS, PLACES } from "./box-machine";
import { BROWSER_RECLAIM_NAMES, CACHE_PACK_EXCLUDES, DISPOSABLE_DIR_NAMES, DISPOSABLE_KEEP_MARKER, HOME_CACHE_DIRS, PROJECT_CACHE_DIRS } from "./box-disposable";
import { PYTHON_PLACE_CLEAN_LIB } from "./box-place-clean";

export { CACHE_PACK_EXCLUDES };

export const RECLAIM_EVERY_MS = 30 * 60_000;
export const RECLAIM_CONTINUE_MS = 5 * 60_000;
export const RECLAIM_TIMEOUT_MS = 90_000;
export const POST_RESTORE_DEDUP_MIN_BYTES = 50 * 1024 * 1024;
export const DEDUP_MIN_BYTES = 64 * 1024;
export const DEDUP_BUDGET_S = 45;
export const POST_RESTORE_DEDUP_BUDGET_S = 20;
export const TMP_MAX_AGE_S = 3600;
export const FRESH_SKIP_S = 60;

export interface ReclaimOptions {
  profiles?: string;
  places?: string;
  locks?: string;
  aptCache?: string;
  systemTmp?: string;
  varTmp?: string;
  cleanCaches?: boolean;
  cleanTmp?: boolean;
  cleanSystemTmp?: boolean;
  cleanRestedPlaces?: boolean;
  skipDogs?: readonly string[];
  keepDogs?: readonly string[];
  dedupBudgetS?: number;
  minDedupBytes?: number;
  tmpMaxAgeS?: number;
  freshSkipS?: number;
}

export type DedupStatus = "ok" | "budget" | "unsupported" | "skipped" | "unknown";

export interface ReclaimReport {
  cachesBytes: number;
  tmpBytes: number;
  restedBytes?: number;
  dedupBytes: number;
  dedupFiles: number;
  dedupStatus: DedupStatus;
  usedBefore?: number;
  usedAfter?: number;
  totalBytes?: number;
}

const SAFE_PATH = /^\/[A-Za-z0-9_./-]{1,200}$/;

function safePath(value: string, label: string): string {
  if (!SAFE_PATH.test(value) || value.includes("..")) throw new Error(`Invalid ${label} path.`);
  return value;
}

const PYTHON_RECLAIM = `import errno, fcntl, hashlib, os, re, stat, struct, sys, time
${PYTHON_PLACE_CLEAN_LIB}
profiles, places, apt_cache = sys.argv[1], sys.argv[2], sys.argv[3]
clean_caches = sys.argv[4] == "1"
clean_tmp = sys.argv[5] == "1"
dedup_budget = float(sys.argv[6])
min_dedup = int(sys.argv[7])
tmp_max_age = float(sys.argv[8])
fresh_skip = float(sys.argv[9])
clean_system_tmp = len(sys.argv) > 10 and sys.argv[10] == "1"
system_tmp = sys.argv[11] if len(sys.argv) > 11 else "/tmp"
var_tmp = sys.argv[12] if len(sys.argv) > 12 else "/var/tmp"
clean_rested_places = len(sys.argv) > 13 and sys.argv[13] == "1"
place_locks = sys.argv[14] if len(sys.argv) > 14 and sys.argv[14] else "${PLACE_LOCKS}"
raw_skip_dogs = sys.argv[15] if len(sys.argv) > 15 else ""

DOG = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
KEEP_DOGS = {name for name in (sys.argv[16] if len(sys.argv) > 16 else "").split(",") if DOG.match(name)}
SKIP_DOGS = {name for name in raw_skip_dogs.split(",") if DOG.match(name)} | KEEP_DOGS
KEEP_MARKER = ${JSON.stringify(DISPOSABLE_KEEP_MARKER)}
HOME_CACHES = tuple(${JSON.stringify(HOME_CACHE_DIRS)})
PROJECT_CACHE_SUBPATHS = tuple(${JSON.stringify(PROJECT_CACHE_DIRS)})
DISPOSABLE_DIR_NAMES = set(${JSON.stringify(DISPOSABLE_DIR_NAMES)})
SYSTEM_TMP_SKIP_NAMES = {
    ".X11-unix",
    ".ICE-unix",
    ".XIM-unix",
    ".font-unix",
    ".Test-unix",
}
SYSTEM_TMP_SKIP_PREFIXES = (
    "dbus-",
    "laterdog",
    ".laterdog",
    ".X",
    "systemd-private-",
    "ssh-",
    "tmux-",
    "pulse-",
)
BROWSER_CACHE_NAMES = set(${JSON.stringify(BROWSER_RECLAIM_NAMES)})
DEDUP_UPPER_SUBDIRS = ("cli", "relay", "fs-tools")
FIDEDUPERANGE = 0xC0189436
FS_IOC_FIEMAP = 0xC020660B
DEDUP_CHUNK = 16 * 1024 * 1024
BLOCK = 4096

def has_keep_marker(path):
    return os.path.exists(os.path.join(path, KEEP_MARKER))

def disk_stat(root):
    try:
        st = os.statvfs(root)
        total = st.f_frsize * st.f_blocks
        used = st.f_frsize * max(0, st.f_blocks - st.f_bfree)
        return used, total
    except OSError:
        return None, None

def safe_lstat(path):
    try:
        return os.lstat(path)
    except OSError:
        return None

def rm_stale_tree(root, cutoff, remove_root=True):
    st = safe_lstat(root)
    if st is None or os.path.islink(root):
        return 0
    if not os.path.isdir(root):
        if st.st_mtime <= cutoff:
            try:
                os.unlink(root)
                return st.st_size
            except OSError:
                return 0
        return 0
    freed = 0
    for cur, dirs, files in os.walk(root, topdown=False, followlinks=False):
        for name in files:
            p = os.path.join(cur, name)
            fst = safe_lstat(p)
            if fst is None:
                continue
            if os.path.islink(p):
                if fst.st_mtime <= cutoff:
                    try:
                        os.unlink(p)
                    except OSError:
                        pass
                continue
            if fst.st_mtime <= cutoff:
                try:
                    os.unlink(p)
                    freed += fst.st_size
                except OSError:
                    pass
        for name in dirs:
            p = os.path.join(cur, name)
            if os.path.islink(p):
                continue
            try:
                os.rmdir(p)
            except OSError:
                pass
    if remove_root:
        try:
            os.rmdir(root)
        except OSError:
            pass
    return freed

def is_protected_tmp_name(name):
    return name in SYSTEM_TMP_SKIP_NAMES or any(name.startswith(prefix) for prefix in SYSTEM_TMP_SKIP_PREFIXES)

def rm_stale_system_tree(root, cutoff, remove_root=True):
    st = safe_lstat(root)
    if st is None or not stat.S_ISDIR(st.st_mode):
        return 0
    root_mtime = st.st_mtime
    freed = 0
    dirs_to_prune = []
    for cur, dirs, files in os.walk(root, topdown=True, followlinks=False):
        kept_dirs = []
        for name in dirs:
            if is_protected_tmp_name(name):
                continue
            p = os.path.join(cur, name)
            dst = safe_lstat(p)
            if dst is not None and stat.S_ISDIR(dst.st_mode):
                kept_dirs.append(name)
                dirs_to_prune.append(p)
        dirs[:] = kept_dirs
        for name in files:
            if is_protected_tmp_name(name):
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

def clean_system_tmp_dir(root, cutoff):
    st = safe_lstat(root)
    if st is None or not stat.S_ISDIR(st.st_mode):
        return 0
    freed = 0
    try:
        entries = list(os.scandir(root))
    except OSError:
        return 0
    for entry in entries:
        if is_protected_tmp_name(entry.name):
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
            freed += rm_stale_system_tree(entry.path, cutoff, remove_root=True)
    return freed

def clean_browser_caches(base, cutoff, max_depth=3):
    if not os.path.isdir(base) or os.path.islink(base):
        return 0
    freed = 0
    stack = [(base, 0)]
    while stack:
        cur, depth = stack.pop()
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
                freed += rm_stale_tree(entry.path, cutoff, remove_root=False)
            elif depth < max_depth:
                stack.append((entry.path, depth + 1))
    return freed

def clean_project_caches(home, cutoff, max_depth=5):
    if not os.path.isdir(home) or os.path.islink(home):
        return 0
    project_tails = {}
    for rel in PROJECT_CACHE_SUBPATHS:
        head, _, tail = rel.partition("/")
        if head and tail:
            project_tails.setdefault(head, []).append(tail)
    freed = 0
    stack = [(home, 0)]
    while stack:
        cur, depth = stack.pop()
        if has_keep_marker(cur):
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
            if name in DISPOSABLE_DIR_NAMES:
                if not has_keep_marker(entry.path):
                    freed += rm_stale_tree(entry.path, cutoff, remove_root=True)
                continue
            if name in project_tails:
                if not has_keep_marker(entry.path):
                    for tail in project_tails[name]:
                        target = os.path.join(entry.path, tail)
                        if os.path.isdir(target) and not os.path.islink(target) and not has_keep_marker(target):
                            freed += rm_stale_tree(target, cutoff, remove_root=True)
                continue
            if depth < max_depth:
                stack.append((entry.path, depth + 1))
    return freed

def extent_at(fd, offset):
    if sys.platform != "linux":
        return None
    buf = bytearray(88)
    struct.pack_into("=QQIIII", buf, 0, offset, 1 << 60, 0, 0, 1, 0)
    try:
        fcntl.ioctl(fd, FS_IOC_FIEMAP, buf, True)
    except OSError:
        return None
    mapped = struct.unpack_from("=I", buf, 20)[0]
    if mapped < 1:
        return None
    fe_logical, fe_physical, fe_length = struct.unpack_from("=QQQ", buf, 32)
    if fe_physical == 0:
        return None
    return (fe_logical, fe_physical, fe_length)

def extent_sig_fd(fd, size):
    e0 = extent_at(fd, 0)
    if e0 is None:
        return None
    if e0[2] >= size:
        return (e0[1],)
    em = extent_at(fd, size // 2)
    ee = extent_at(fd, max(0, size - 1))
    if em is None or ee is None:
        return None
    return (e0[1], em[1], ee[1])

def extent_sig_path(path, size):
    if sys.platform != "linux":
        return None
    fd = -1
    try:
        fd = os.open(path, os.O_RDONLY)
        return extent_sig_fd(fd, size)
    except OSError:
        return None
    finally:
        if fd >= 0:
            os.close(fd)

def dedup_pair(src_path, dst_path, size):
    src_fd = dst_fd = -1
    total = 0
    try:
        src_fd = os.open(src_path, os.O_RDONLY)
        dst_fd = os.open(dst_path, os.O_RDONLY)
        se = extent_sig_fd(src_fd, size)
        de = extent_sig_fd(dst_fd, size)
        if se is not None and de is not None and se == de:
            return 0, "same"
        buf = bytearray(56)
        off = 0
        tried_rw = False
        while off < size:
            want = min(DEDUP_CHUNK, size - off)
            struct.pack_into("=QQHHIqQQiI", buf, 0, off, want, 1, 0, 0, dst_fd, off, 0, 0, 0)
            try:
                fcntl.ioctl(src_fd, FIDEDUPERANGE, buf, True)
            except OSError as exc:
                if exc.errno == errno.EPERM and not tried_rw:
                    tried_rw = True
                    try:
                        rw_fd = os.open(dst_path, os.O_RDWR)
                    except OSError:
                        return total, "err"
                    os.close(dst_fd)
                    dst_fd = rw_fd
                    continue
                if exc.errno == errno.EINVAL and (want % BLOCK) != 0:
                    aligned = (want // BLOCK) * BLOCK
                    if aligned == 0:
                        break
                    struct.pack_into("=QQHHIqQQiI", buf, 0, off, aligned, 1, 0, 0, dst_fd, off, 0, 0, 0)
                    try:
                        fcntl.ioctl(src_fd, FIDEDUPERANGE, buf, True)
                    except OSError as exc2:
                        if exc2.errno in (errno.EOPNOTSUPP, errno.ENOTTY, errno.ENOSYS):
                            return total, "unsupported"
                        return total, "err"
                    want = aligned
                elif exc.errno in (errno.EOPNOTSUPP, errno.ENOTTY, errno.ENOSYS):
                    return total, "unsupported"
                else:
                    return total, "err"
            deduped, status = struct.unpack_from("=Qi", buf, 40)
            if status != 0 or deduped <= 0:
                break
            total += deduped
            off += deduped
            if off < size and (off % BLOCK) != 0:
                break
        return total, "ok"
    except OSError:
        return total, "err"
    finally:
        if src_fd >= 0:
            os.close(src_fd)
        if dst_fd >= 0:
            os.close(dst_fd)

def quick_sample(path, size):
    try:
        with open(path, "rb") as fh:
            head = fh.read(4096)
            mid_off = max(0, (size // 2) - 2048)
            fh.seek(mid_off)
            mid = fh.read(4096)
            fh.seek(max(0, size - 4096))
            tail = fh.read(4096)
            return hashlib.blake2b(head + mid + tail, digest_size=16).digest()
    except OSError:
        return None

def full_sha256(path, deadline):
    h = hashlib.sha256()
    try:
        with open(path, "rb") as fh:
            while True:
                if time.monotonic() > deadline:
                    return None
                chunk = fh.read(1048576)
                if not chunk:
                    break
                h.update(chunk)
        return h.digest()
    except OSError:
        return None

now = time.time()
fresh_cutoff = now - fresh_skip
used_before, total_bytes = disk_stat(profiles if os.path.isdir(profiles) else "/")
caches_bytes = 0
tmp_bytes = 0
rested_bytes = 0

if clean_caches:
    if os.path.isdir(profiles):
        try:
            dog_entries = list(os.scandir(profiles))
        except OSError:
            dog_entries = []
        for entry in dog_entries:
            if not DOG.match(entry.name) or entry.name in KEEP_DOGS or entry.is_symlink() or not entry.is_dir(follow_symlinks=False):
                continue
            home = os.path.join(entry.path, "home")
            if os.path.isdir(home) and not os.path.islink(home):
                for rel in HOME_CACHES:
                    target = os.path.join(home, rel)
                    if not has_keep_marker(target):
                        caches_bytes += rm_stale_tree(target, fresh_cutoff, remove_root=True)
                caches_bytes += clean_project_caches(home, fresh_cutoff)
                caches_bytes += clean_browser_caches(os.path.join(home, ".config", "chromium"), fresh_cutoff)
            caches_bytes += clean_browser_caches(os.path.join(entry.path, "chromium"), fresh_cutoff)
            caches_bytes += clean_browser_caches(os.path.join(entry.path, "chromium-headless"), fresh_cutoff)
    if os.path.isdir(apt_cache) and not os.path.islink(apt_cache):
        try:
            for entry in os.scandir(apt_cache):
                if entry.name.endswith(".deb") and not entry.is_symlink() and entry.is_file(follow_symlinks=False):
                    fst = safe_lstat(entry.path)
                    if fst and fst.st_mtime <= fresh_cutoff:
                        try:
                            os.unlink(entry.path)
                            caches_bytes += fst.st_size
                        except OSError:
                            pass
        except OSError:
            pass

def dog_profile_active(name):
    return (
        name in SKIP_DOGS
        or os.path.exists(os.path.join(profiles, name))
        or os.path.exists(os.path.join(profiles, ".incoming-" + name))
        or os.path.exists(os.path.join(profiles, ".leaving-" + name))
    )

if clean_tmp and os.path.isdir(places):
    try:
        place_entries = list(os.scandir(places))
    except OSError:
        place_entries = []
    for entry in place_entries:
        if not DOG.match(entry.name) or entry.name in KEEP_DOGS or entry.is_symlink() or not entry.is_dir(follow_symlinks=False):
            continue
        dog_tmp = os.path.join(entry.path, "tmp")
        if not os.path.isdir(dog_tmp) or os.path.islink(dog_tmp):
            continue
        present = dog_profile_active(entry.name)
        cutoff = now - tmp_max_age if present else fresh_cutoff
        tmp_bytes += rm_stale_tree(dog_tmp, cutoff, remove_root=False)

if clean_rested_places and os.path.isdir(places):
    try:
        rested_entries = list(os.scandir(places))
    except OSError:
        rested_entries = []
    for entry in rested_entries:
        if not DOG.match(entry.name) or entry.is_symlink() or not entry.is_dir(follow_symlinks=False):
            continue
        if dog_profile_active(entry.name):
            continue
        rested_bytes += clean_rested_place(entry.path, fresh_cutoff, None, place_locks, lambda n=entry.name: dog_profile_active(n))

if clean_system_tmp:
    seen_sys_tmp = set()
    sys_cutoff = now - tmp_max_age
    for candidate in (system_tmp, var_tmp):
        try:
            real_candidate = os.path.realpath(candidate)
        except OSError:
            real_candidate = candidate
        if real_candidate in seen_sys_tmp:
            continue
        seen_sys_tmp.add(real_candidate)
        tmp_bytes += clean_system_tmp_dir(candidate, sys_cutoff)

if caches_bytes + tmp_bytes + rested_bytes > 0:
    try:
        os.sync()
    except OSError:
        pass

dedup_bytes = 0
dedup_files = 0
dedup_status = "skipped"

if dedup_budget > 0:
    if sys.platform != "linux":
        dedup_status = "unsupported"
    else:
        deadline = time.monotonic() + dedup_budget
        dedup_status = "ok"
        by_size = {}
        seen_inodes = set()
        scan_roots = []
        if os.path.isdir(profiles):
            try:
                for e in os.scandir(profiles):
                    if DOG.match(e.name) and e.name not in KEEP_DOGS and not e.is_symlink() and e.is_dir(follow_symlinks=False):
                        scan_roots.append(e.path)
            except OSError:
                pass
        if os.path.isdir(places):
            try:
                for e in os.scandir(places):
                    if DOG.match(e.name) and e.name not in KEEP_DOGS and not e.is_symlink() and e.is_dir(follow_symlinks=False):
                        d = os.path.join(e.path, "data")
                        if os.path.isdir(d) and not os.path.islink(d):
                            scan_roots.append(d)
                        upper = os.path.join(e.path, "engine-upper")
                        if os.path.isdir(upper) and not os.path.islink(upper):
                            for sub in DEDUP_UPPER_SUBDIRS:
                                u = os.path.join(upper, sub)
                                if os.path.isdir(u) and not os.path.islink(u):
                                    scan_roots.append(u)
            except OSError:
                pass
        for root in scan_roots:
            if time.monotonic() > deadline:
                dedup_status = "budget"
                break
            stack = [root]
            while stack:
                if time.monotonic() > deadline:
                    dedup_status = "budget"
                    break
                cur = stack.pop()
                try:
                    it = os.scandir(cur)
                except OSError:
                    continue
                with it:
                    for entry in it:
                        try:
                            if entry.is_symlink():
                                continue
                            if entry.is_dir(follow_symlinks=False):
                                stack.append(entry.path)
                                continue
                            if not entry.is_file(follow_symlinks=False):
                                continue
                            st = entry.stat(follow_symlinks=False)
                        except OSError:
                            continue
                        if st.st_size < min_dedup or st.st_mtime > fresh_cutoff:
                            continue
                        inode_key = (st.st_dev, st.st_ino)
                        if inode_key in seen_inodes:
                            continue
                        seen_inodes.add(inode_key)
                        by_size.setdefault((st.st_dev, st.st_size), []).append(entry.path)
        for (_, size), paths in sorted(by_size.items(), key=lambda kv: kv[0][1], reverse=True):
            if len(paths) < 2:
                continue
            if time.monotonic() > deadline:
                dedup_status = "budget"
                break
            unique_paths = []
            seen_extents = set()
            for p in paths:
                sig = extent_sig_path(p, size)
                if sig is not None:
                    if sig in seen_extents:
                        continue
                    seen_extents.add(sig)
                unique_paths.append(p)
            if len(unique_paths) < 2:
                continue
            by_sample = {}
            for p in unique_paths:
                if time.monotonic() > deadline:
                    dedup_status = "budget"
                    break
                sample = quick_sample(p, size)
                if sample is not None:
                    by_sample.setdefault(sample, []).append(p)
            if dedup_status == "budget":
                break
            for spaths in by_sample.values():
                if len(spaths) < 2:
                    continue
                by_hash = {}
                for p in spaths:
                    digest = full_sha256(p, deadline)
                    if digest is None:
                        if time.monotonic() > deadline:
                            dedup_status = "budget"
                            break
                        continue
                    by_hash.setdefault(digest, []).append(p)
                if dedup_status == "budget":
                    break
                for hpaths in by_hash.values():
                    if len(hpaths) < 2:
                        continue
                    src = hpaths[0]
                    for dst in hpaths[1:]:
                        if time.monotonic() > deadline:
                            dedup_status = "budget"
                            break
                        done, st_code = dedup_pair(src, dst, size)
                        if st_code == "unsupported":
                            dedup_status = "unsupported"
                            break
                        if done > 0:
                            dedup_bytes += done
                            dedup_files += 1
                    if dedup_status in ("unsupported", "budget"):
                        break
                if dedup_status in ("unsupported", "budget"):
                    break
            if dedup_status in ("unsupported", "budget"):
                break

if caches_bytes + tmp_bytes + rested_bytes + dedup_bytes > 0:
    try:
        os.sync()
    except OSError:
        pass

used_after, total_after = disk_stat(profiles if os.path.isdir(profiles) else "/")
print(f"caches_bytes={caches_bytes}")
print(f"tmp_bytes={tmp_bytes}")
if rested_bytes > 0:
    print(f"rested_bytes={rested_bytes}")
print(f"dedup_bytes={dedup_bytes}")
print(f"dedup_files={dedup_files}")
print(f"dedup_status={dedup_status}")
if used_before is not None:
    print(f"used_before={used_before}")
if used_after is not None:
    print(f"used_after={used_after}")
if (total_after or total_bytes) is not None:
    print(f"total_bytes={total_after or total_bytes}")
`;

const DOG_ID = /^[A-Za-z0-9_-]{1,64}$/;

export function reclaimSpaceArgv(options: ReclaimOptions = {}): string[] {
  const profiles = safePath(options.profiles ?? BOX_PROFILES, "profiles");
  const places = safePath(options.places ?? PLACES, "places");
  const locks = safePath(options.locks ?? PLACE_LOCKS, "locks");
  const aptCache = safePath(options.aptCache ?? "/var/cache/apt/archives", "aptCache");
  const systemTmp = safePath(options.systemTmp ?? "/tmp", "systemTmp");
  const varTmp = safePath(options.varTmp ?? "/var/tmp", "varTmp");
  const cleanCaches = options.cleanCaches === false ? "0" : "1";
  const cleanTmp = options.cleanTmp === false ? "0" : "1";
  const cleanSystemTmp = options.cleanSystemTmp === true ? "1" : "0";
  const cleanRestedPlaces = (options.cleanRestedPlaces ?? (options.cleanCaches !== false && options.cleanTmp !== false)) ? "1" : "0";
  const skipDogs = [...new Set((options.skipDogs ?? []).filter((dog) => DOG_ID.test(dog)))].join(",");
  const dedupBudgetS = String(Math.max(0, Math.min(120, Math.round(options.dedupBudgetS ?? DEDUP_BUDGET_S))));
  const minDedupBytes = String(Math.max(4096, Math.round(options.minDedupBytes ?? DEDUP_MIN_BYTES)));
  const tmpMaxAgeS = String(Math.max(0, Math.round(options.tmpMaxAgeS ?? TMP_MAX_AGE_S)));
  const freshSkipS = String(Math.max(0, Math.round(options.freshSkipS ?? FRESH_SKIP_S)));
  const keepDogs = [...new Set((options.keepDogs ?? []).filter((dog) => DOG_ID.test(dog)))].join(",");
  return ["python3", "-I", "-c", PYTHON_RECLAIM, profiles, places, aptCache, cleanCaches, cleanTmp, dedupBudgetS, minDedupBytes, tmpMaxAgeS, freshSkipS, cleanSystemTmp, systemTmp, varTmp, cleanRestedPlaces, locks, skipDogs, ...(keepDogs ? [keepDogs] : [])];
}

const shellQuote = (value: string): string => `'${value.replace(/'/g, "'\\''")}'`;

export function reclaimSpaceScript(options: ReclaimOptions = {}): string {
  return reclaimSpaceArgv(options).map(shellQuote).join(" ");
}

const VALID_STATUS: readonly DedupStatus[] = ["ok", "budget", "unsupported", "skipped", "unknown"];

export function readReclaim(out: string): ReclaimReport {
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
  const rawStatus = values.dedup_status as DedupStatus | undefined;
  const dedupStatus: DedupStatus = rawStatus && VALID_STATUS.includes(rawStatus) ? rawStatus : "unknown";
  const restedBytes = num("rested_bytes");
  const usedBefore = num("used_before");
  const usedAfter = num("used_after");
  const totalBytes = num("total_bytes");
  return {
    cachesBytes: num("caches_bytes") ?? 0,
    tmpBytes: num("tmp_bytes") ?? 0,
    ...(restedBytes === undefined ? {} : { restedBytes }),
    dedupBytes: num("dedup_bytes") ?? 0,
    dedupFiles: num("dedup_files") ?? 0,
    dedupStatus,
    ...(usedBefore === undefined ? {} : { usedBefore }),
    ...(usedAfter === undefined ? {} : { usedAfter }),
    ...(totalBytes === undefined ? {} : { totalBytes }),
  };
}

export function reclaimedTotal(report: ReclaimReport): number {
  return report.cachesBytes + report.tmpBytes + (report.restedBytes ?? 0) + report.dedupBytes;
}

const formatBytes = (bytes: number): string => bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GB` : `${Math.round(bytes / (1024 ** 2))} MB`;

const joinParts = (parts: string[]): string => parts.length <= 2 ? parts.join(" and ") : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;

export function reclaimedSpaceLine(report: ReclaimReport): string {
  const parts: string[] = [];
  const cleared = report.cachesBytes + report.tmpBytes;
  if (cleared > 0) parts.push(`cleared ${formatBytes(cleared)} of caches and temp files`);
  if ((report.restedBytes ?? 0) > 0) parts.push(`reclaimed ${formatBytes(report.restedBytes!)} from rested dogs`);
  if (report.dedupBytes > 0) parts.push(`deduplicated ${formatBytes(report.dedupBytes)} across ${report.dedupFiles} ${report.dedupFiles === 1 ? "file" : "files"}`);
  const action = parts.length ? joinParts(parts) : "found no reclaimable caches or duplicate files";
  const disk = report.usedAfter !== undefined && report.totalBytes ? `; the box's disk now holds ${(report.usedAfter / 1024 ** 3).toFixed(1)} of ${(report.totalBytes / 1024 ** 3).toFixed(1)} GB` : "";
  const note = report.dedupStatus === "budget" ? " (dedup hit time budget)" : report.dedupStatus === "unsupported" ? " (dedup unsupported on this filesystem)" : "";
  return `laterdog computers: [box] made room: ${action}${disk}${note}`;
}
