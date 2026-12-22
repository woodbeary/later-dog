import { COMMAND_SHELL_LEVEL, ENTER_DOG, FIRST_DOG_UID, PLACE_LOCKS, PLACES, boxHome } from "./box-machine";
import { keepUnsentCommand, mayKeepUnsent } from "./unsent-work";

const DOG_ID = /^[A-Za-z0-9_-]{1,64}$/;
const SAFE_PATH = /^\/[A-Za-z0-9_./-]{1,200}$/;

function checkedPath(value: string, label: string): string {
  if (!SAFE_PATH.test(value) || value.includes("..")) throw new Error(`Invalid ${label} path.`);
  return value;
}

export const WORK_FOLDER_FLUSH_TIMEOUT_MS = 60_000;

export const WORK_FOLDER_FLUSH_COMMAND =
  'set -u; d=/home/dog/.laterdog-engine/work-folders; if test -d "$d" && compgen -G "$d/*/grant.json" >/dev/null; then if test -x "$d/helper-native" && ! test -e "$d/helper-native.off"; then "$d/helper-native" flush-all; c=$?; if test $c -le 1; then exit $c; fi; echo "folder tool stopped with exit $c; this save runs on node" >&2; fi; exec node "$d/helper.mjs" flush-all; fi';

export function flushDogWorkFoldersScript(
  dog: string,
  uid: number,
  paths: { profiles?: string; places?: string; boxStopping?: boolean } = {},
): string {
  if (!DOG_ID.test(dog) || !Number.isSafeInteger(uid) || uid < FIRST_DOG_UID) return "exit 0";
  const places = checkedPath(paths.places ?? PLACES, "places");
  const place = `${places}/${dog}`;
  const idle = paths.boxStopping ? "" : `! pgrep -U ${uid} >/dev/null 2>&1`;
  return [
    ...inPlaceWithWorkFolders(place, uid, paths.boxStopping ? 1 : 0),
    ...(idle ? [`${idle} || exit 0`] : []),
    asDog(dog, uid, WORK_FOLDER_FLUSH_COMMAND, paths.profiles),
  ].join("\n");
}

export function keepUnsentWorkScript(dog: string, uid: number, generation: number): string {
  if (!DOG_ID.test(dog) || !mayKeepUnsent(uid)) return "exit 0";
  return [...inPlaceWithWorkFolders(`${PLACES}/${dog}`, uid, 1), asDog(dog, uid, keepUnsentCommand(generation))].join("\n");
}

function inPlaceWithWorkFolders(place: string, uid: number, notMounted: number): string[] {
  return [
    "set -u",
    `d='${place}/engine-upper/work-folders'`,
    `compgen -G "$d/*/grant.json" >/dev/null || exit 0`,
    `mountpoint -q '${place}/engine' && [ -e '/run/netns/ldbox${uid}' ] || exit ${notMounted}`,
  ];
}

function asDog(dog: string, uid: number, command: string, profiles?: string): string {
  const home = profiles ? `${checkedPath(profiles, "profiles")}/${dog}/home` : boxHome(dog);
  const inner = command.replace(/'/g, "'\\''");
  return `exec env HOME='${home}' USER=dog LOGNAME=dog SHELL=/bin/bash LANG=C.UTF-8 TZ=UTC NO_AT_BRIDGE=1 SHLVL=${COMMAND_SHELL_LEVEL} LATERDOG_BOX_DOG='${dog}' LATERDOG_CWD='${home}' '${ENTER_DOG}' '${dog}' '${uid}' bash -c '${inner}'`;
}

export const PYTHON_PLACE_CLEAN_LIB = `import fcntl, hashlib, json, os, re, stat, subprocess, sys

FIRST_DOG_UID = ${FIRST_DOG_UID}
HEX64 = re.compile(r"^[0-9a-f]{64}$")
PLACE_DOG_ID = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
DISPOSABLE_UPPER_DIRS = ("cli", "relay", "fs-tools", "run", "locks", "turn-file-history")

def place_lstat(path):
    try:
        return os.lstat(path)
    except OSError:
        return None

def open_parent(path):
    full = os.path.abspath(path)
    fd = os.open("/", os.O_RDONLY | os.O_DIRECTORY)
    for part in [p for p in os.path.dirname(full).split("/") if p]:
        try:
            below = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
        finally:
            os.close(fd)
        fd = below
    return fd, os.path.basename(full)
def stat_at(fd, name):
    try:
        return os.stat(name, dir_fd=fd, follow_symlinks=False)
    except OSError:
        return None
def remove_at(fd, name, directory=False):
    try:
        if directory:
            os.rmdir(name, dir_fd=fd)
        else:
            os.unlink(name, dir_fd=fd)
        return True
    except OSError:
        return False
def lstat_path(path):
    try:
        fd, name = open_parent(path)
    except OSError:
        return None
    try:
        return stat_at(fd, name)
    finally:
        os.close(fd)
def remove_path(path, directory=False):
    try:
        fd, name = open_parent(path)
    except OSError:
        return False
    try:
        return remove_at(fd, name, directory)
    finally:
        os.close(fd)
def walk_at(root, topdown=False):
    try:
        fd, name = open_parent(root)
    except OSError:
        return
    try:
        yield from os.fwalk(name, topdown=topdown, follow_symlinks=False, dir_fd=fd)
    except OSError:
        return
    finally:
        os.close(fd)
def rm_tree_all(root):
    st = lstat_path(root)
    if st is None:
        return 0
    if not stat.S_ISDIR(st.st_mode):
        return st.st_size if remove_path(root) and stat.S_ISREG(st.st_mode) else 0
    freed = 0
    for cur, dirs, files, fd in walk_at(root):
        for name in files:
            fst = stat_at(fd, name)
            if fst is not None and remove_at(fd, name) and stat.S_ISREG(fst.st_mode):
                freed += fst.st_size
        for name in dirs:
            dst = stat_at(fd, name)
            if dst is not None:
                remove_at(fd, name, stat.S_ISDIR(dst.st_mode))
    remove_path(root, True)
    return freed
def rm_tree_contents(root):
    st = lstat_path(root)
    if st is None or not stat.S_ISDIR(st.st_mode):
        return 0
    freed = 0
    try:
        entries = list(os.scandir(root))
    except OSError:
        return 0
    for entry in entries:
        freed += rm_tree_all(entry.path)
    return freed
def prune_empty_tree(root):
    st = lstat_path(root)
    if st is None or not stat.S_ISDIR(st.st_mode):
        return
    for cur, dirs, _, fd in walk_at(root):
        for name in dirs:
            dst = stat_at(fd, name)
            if dst is not None and stat.S_ISDIR(dst.st_mode):
                remove_at(fd, name, True)
    remove_path(root, True)
def acquire_place_lock(lock_dir, dog):
    if not lock_dir or not PLACE_DOG_ID.match(dog):
        return None
    try:
        os.makedirs(lock_dir, mode=0o700, exist_ok=True)
    except OSError:
        return None
    lock_path = os.path.join(lock_dir, dog + ".lock")
    flags = os.O_CREAT | os.O_RDWR | getattr(os, "O_NOFOLLOW", 0)
    fd = -1
    try:
        fd = os.open(lock_path, flags, 0o600)
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        return fd
    except OSError:
        if fd >= 0:
            try:
                os.close(fd)
            except OSError:
                pass
        return None

def unescape_mount(value):
    return (
        value.replace("\\\\040", " ")
        .replace("\\\\011", "\\t")
        .replace("\\\\012", "\\n")
        .replace("\\\\134", "\\\\")
    )

def proc_mounts_has(path):
    try:
        real = os.path.realpath(path)
    except OSError:
        real = path
    targets = {path, real}
    try:
        with open("/proc/self/mounts", "r", encoding="utf-8", errors="replace") as fh:
            for line in fh:
                parts = line.split(" ")
                if len(parts) >= 2 and unescape_mount(parts[1]) in targets:
                    return True
    except OSError:
        return sys.platform == "linux"
    return False

def is_mountpoint(path):
    st = place_lstat(path)
    if st is None or not stat.S_ISDIR(st.st_mode):
        return False
    return os.path.ismount(path) or proc_mounts_has(path)

def unmount_engine(place):
    engine = os.path.join(place, "engine")
    if not is_mountpoint(engine):
        return True
    try:
        subprocess.run(["umount", engine], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=15)
    except (OSError, subprocess.SubprocessError):
        return False
    return not is_mountpoint(engine)

def place_uids(place, explicit_uid=None):
    uids = set()
    if explicit_uid is not None and explicit_uid >= FIRST_DOG_UID:
        uids.add(explicit_uid)
    for sub in ("data", "tmp", "engine-upper", "engine-work"):
        st = place_lstat(os.path.join(place, sub))
        if st is not None and st.st_uid >= FIRST_DOG_UID:
            uids.add(st.st_uid)
    return uids

def uid_has_running_procs(uids):
    valid = {u for u in uids if isinstance(u, int) and u >= FIRST_DOG_UID}
    if not valid:
        return False
    if sys.platform == "linux" and os.path.isdir("/proc"):
        try:
            entries = os.listdir("/proc")
        except OSError:
            return True
        for name in entries:
            if not name.isdigit():
                continue
            try:
                with open("/proc/" + name + "/status", "r", encoding="utf-8", errors="replace") as fh:
                    for line in fh:
                        if line.startswith("Uid:"):
                            for token in line.split()[1:]:
                                if token.isdigit() and int(token) in valid:
                                    return True
                            break
            except OSError:
                continue
        return False
    for u in valid:
        try:
            res = subprocess.run(["pgrep", "-U", str(u)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5)
            if res.returncode == 0:
                return True
        except (OSError, subprocess.SubprocessError):
            continue
    return False

def proc_uses_place(place):
    if sys.platform != "linux" or not os.path.isdir("/proc"):
        return False
    prefix = place.rstrip("/") + "/"
    my_pid = str(os.getpid())
    def below(val):
        return val == place or val.startswith(prefix)
    try:
        entries = os.listdir("/proc")
    except OSError:
        return True
    for name in entries:
        if not name.isdigit() or name == my_pid:
            continue
        pdir = "/proc/" + name
        for ref in (pdir + "/cwd", pdir + "/root"):
            try:
                if below(os.readlink(ref)):
                    return True
            except OSError:
                pass
        try:
            for fd in os.listdir(pdir + "/fd"):
                try:
                    if below(os.readlink(pdir + "/fd/" + fd)):
                        return True
                except OSError:
                    pass
        except OSError:
            pass
        try:
            with open(pdir + "/maps", "r", encoding="utf-8", errors="replace") as fh:
                for row in fh:
                    fields = row.rstrip("\\n").split(None, 5)
                    if len(fields) == 6 and below(fields[5]):
                        return True
        except OSError:
            pass
    return False

def place_in_use(place, explicit_uid=None):
    return uid_has_running_procs(place_uids(place, explicit_uid)) or proc_uses_place(place)

def place_has_fresh_activity(place, cutoff):
    st = place_lstat(place)
    if st is not None and st.st_mtime > cutoff:
        return True
    for sub in ("data", "engine-upper"):
        root = os.path.join(place, sub)
        rst = place_lstat(root)
        if rst is None:
            continue
        if rst.st_mtime > cutoff:
            return True
        if stat.S_ISDIR(rst.st_mode):
            for cur, dirs, files in os.walk(root, topdown=True, followlinks=False):
                for name in dirs:
                    dst = place_lstat(os.path.join(cur, name))
                    if dst is not None and dst.st_mtime > cutoff:
                        return True
                for name in files:
                    fst = place_lstat(os.path.join(cur, name))
                    if fst is not None and fst.st_mtime > cutoff:
                        return True
    return False

def no_symlink_host_path(place_data, rel):
    parts = rel.split("/")
    if not parts or any(part in ("", ".", "..") for part in parts):
        return None, False
    cur = place_data
    root_st = place_lstat(cur)
    if root_st is None or not stat.S_ISDIR(root_st.st_mode):
        return None, False
    for idx, part in enumerate(parts):
        cur = os.path.join(cur, part)
        st = place_lstat(cur)
        if st is None:
            return cur, False
        if stat.S_ISLNK(st.st_mode):
            return None, False
        if idx < len(parts) - 1 and not stat.S_ISDIR(st.st_mode):
            return None, False
    return cur, True

def binding_dependencies(binding):
    deps = set()
    if not isinstance(binding, dict):
        return deps
    link_projects = binding.get("linkProjects")
    if isinstance(link_projects, list):
        for item in link_projects:
            if isinstance(item, str) and item.startswith("/data/") and os.path.normpath(item) == item:
                deps.add(item)
    aliases = binding.get("aliases")
    if isinstance(aliases, list):
        for alias in aliases:
            if not isinstance(alias, dict):
                continue
            name = alias.get("name")
            if isinstance(name, str) and name and "/" not in name and name not in (".", ".."):
                deps.add("/data/" + name)
            target = alias.get("target")
            if isinstance(target, str) and target.startswith("/data/") and os.path.normpath(target) == target:
                deps.add(target)
    return deps

def verify_clean_workfolder(wf_dir, place_data):
    grant_file = os.path.join(wf_dir, "grant.json")
    try:
        with open(grant_file, "r", encoding="utf-8") as fh:
            binding = json.load(fh)
    except (OSError, ValueError):
        return "dirty", None, None, set()
    if not isinstance(binding, dict):
        return "dirty", None, None, set()
    deps = binding_dependencies(binding)
    logical = binding.get("path")
    grant = binding.get("grant")
    if not isinstance(logical, str) or not isinstance(grant, dict):
        return "dirty", None, None, deps
    if not logical.startswith("/data/") or os.path.normpath(logical) != logical:
        return "dirty", None, None, deps
    if hashlib.sha256(logical.encode("utf-8")).hexdigest() != os.path.basename(wf_dir):
        return "dirty", logical, None, deps
    rel = logical[len("/data/"):]
    host_path, exists = no_symlink_host_path(place_data, rel)
    if host_path is None:
        return "dirty", logical, None, deps
    if os.path.exists(os.path.join(wf_dir, "rebuilding.json")) or os.path.exists(os.path.join(wf_dir, "release.json")):
        return "dirty", logical, host_path if exists else None, deps
    if not exists:
        return "missing", logical, None, deps
    checked_file = os.path.join(wf_dir, "checked.json")
    try:
        with open(checked_file, "r", encoding="utf-8") as fh:
            checked = json.load(fh)
    except (OSError, ValueError):
        return "dirty", logical, host_path, deps
    if not isinstance(checked, dict) or checked.get("version") != 1:
        return "dirty", logical, host_path, deps
    if checked.get("uri") != grant.get("baseUrl") or checked.get("guest") != grant.get("guestId"):
        return "dirty", logical, host_path, deps
    root_id = checked.get("rootId")
    files_list = checked.get("files")
    if not isinstance(root_id, str) or not isinstance(files_list, list):
        return "dirty", logical, host_path, deps
    root_st = place_lstat(host_path)
    if root_st is None or not stat.S_ISDIR(root_st.st_mode):
        return "dirty", logical, host_path, deps
    if f"{root_st.st_dev}:{root_st.st_ino}" != root_id:
        return "dirty", logical, host_path, deps
    expected = {}
    for item in files_list:
        if not isinstance(item, dict):
            return "dirty", logical, host_path, deps
        entry = item.get("entry")
        stamp = item.get("stamp")
        if not isinstance(entry, dict) or not isinstance(entry.get("path"), str) or not isinstance(stamp, str):
            return "dirty", logical, host_path, deps
        path = entry["path"]
        if path in expected:
            return "dirty", logical, host_path, deps
        expected[path] = stamp
    aliases = {}
    if logical == "/data/.laterdog-owned-work/visible" and isinstance(binding.get("aliases"), list):
        for alias in binding["aliases"]:
            if isinstance(alias, dict) and isinstance(alias.get("name"), str) and alias["name"]:
                aliases[alias["name"]] = "../../" + alias["name"]
    matched = 0
    stack = [("", host_path)]
    while stack:
        rel_dir, abs_dir = stack.pop()
        try:
            entries = list(os.scandir(abs_dir))
        except OSError:
            return "dirty", logical, host_path, deps
        for entry in entries:
            child_rel = entry.name if not rel_dir else rel_dir + "/" + entry.name
            child_abs = entry.path
            st = place_lstat(child_abs)
            if st is None:
                return "dirty", logical, host_path, deps
            if not rel_dir and entry.name in aliases:
                if not stat.S_ISLNK(st.st_mode):
                    return "dirty", logical, host_path, deps
                try:
                    if os.readlink(child_abs) != aliases[entry.name]:
                        return "dirty", logical, host_path, deps
                except OSError:
                    return "dirty", logical, host_path, deps
                continue
            st_str = f"{st.st_dev}:{st.st_ino}:{st.st_size}:{st.st_mode}:{st.st_mtime_ns}:{st.st_ctime_ns}"
            if expected.get(child_rel) != st_str:
                return "dirty", logical, host_path, deps
            matched += 1
            if stat.S_ISDIR(st.st_mode):
                stack.append((child_rel, child_abs))
    if matched != len(expected):
        return "dirty", logical, host_path, deps
    return "clean", logical, host_path, deps

def overlaps_any(path, protected):
    p = path.rstrip("/")
    for other in protected:
        o = other.rstrip("/")
        if p == o or p.startswith(o + "/") or o.startswith(p + "/"):
            return True
    return False

def clean_engine_launch_dir(launch_dir):
    st = place_lstat(launch_dir)
    if st is None:
        return 0, False
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
        return rm_tree_all(launch_dir), False
    freed = 0
    preserve_state = False
    try:
        entries = list(os.scandir(launch_dir))
    except OSError:
        return 0, True
    for entry in entries:
        if entry.name == ".transcript-recovery":
            rst = place_lstat(entry.path)
            if rst is None:
                continue
            if stat.S_ISDIR(rst.st_mode) and not stat.S_ISLNK(rst.st_mode):
                try:
                    has_items = any(os.scandir(entry.path))
                except OSError:
                    preserve_state = True
                    continue
                if has_items:
                    preserve_state = True
                else:
                    if not remove_path(entry.path, True):
                        preserve_state = True
            else:
                preserve_state = True
            continue
        freed += rm_tree_all(entry.path)
    if not preserve_state:
        remove_path(launch_dir, True)
    return freed, preserve_state

def providers_has_uncheckpointed_transcripts(providers_dir, state_dir):
    max_state_ns = None
    sst = place_lstat(state_dir)
    if sst is not None:
        if not stat.S_ISDIR(sst.st_mode):
            return True
        try:
            for entry in os.scandir(state_dir):
                if not entry.name.endswith(".json") or entry.is_symlink() or not entry.is_file(follow_symlinks=False):
                    continue
                fst = place_lstat(entry.path)
                if fst is None:
                    return True
                if max_state_ns is None or fst.st_mtime_ns > max_state_ns:
                    max_state_ns = fst.st_mtime_ns
        except OSError:
            return True
    stack = [providers_dir]
    while stack:
        cur = stack.pop()
        try:
            entries = list(os.scandir(cur))
        except OSError:
            return True
        for entry in entries:
            est = place_lstat(entry.path)
            if est is None:
                return True
            if stat.S_ISLNK(est.st_mode):
                continue
            if stat.S_ISDIR(est.st_mode):
                stack.append(entry.path)
                continue
            if entry.name.endswith(".preserved"):
                return True
            if entry.name.endswith(".jsonl"):
                if max_state_ns is None or est.st_mtime_ns > max_state_ns:
                    return True
    return False

def work_folder_records(place_data, wf_root):
    wf_records = []
    dirty_scan_err = False
    if os.path.isdir(wf_root) and not os.path.islink(wf_root):
        try:
            wf_entries = list(os.scandir(wf_root))
        except OSError:
            wf_entries = []
            dirty_scan_err = True
        for entry in wf_entries:
            if not HEX64.match(entry.name) or entry.is_symlink() or not entry.is_dir(follow_symlinks=False):
                continue
            verdict, logical, host_path, deps = verify_clean_workfolder(entry.path, place_data)
            wf_records.append({
                "wf_dir": entry.path,
                "logical": logical,
                "host_path": host_path,
                "verdict": verdict,
                "deps": deps,
            })
    protected = set()
    changed = True
    while changed:
        changed = False
        needed_logicals = set()
        for rec in wf_records:
            if rec["verdict"] == "dirty":
                if rec["host_path"]:
                    protected.add(rec["host_path"])
                for dep in rec["deps"]:
                    needed_logicals.add(dep)
                    rel = dep[len("/data/"):]
                    dep_host, _ = no_symlink_host_path(place_data, rel)
                    if dep_host:
                        protected.add(dep_host)
        for rec in wf_records:
            if rec["verdict"] == "dirty":
                continue
            if rec["logical"] and rec["logical"] in needed_logicals:
                rec["verdict"] = "dirty"
                changed = True
            elif rec["verdict"] == "clean" and rec["host_path"] and overlaps_any(rec["host_path"], protected):
                rec["verdict"] = "dirty"
                changed = True
    return wf_records, protected, dirty_scan_err

def clean_rested_place(place, cutoff=None, explicit_uid=None, lock_dir=None, active_check=None):
    st = place_lstat(place)
    if st is None or not stat.S_ISDIR(st.st_mode):
        return 0
    lock_fd = None
    if lock_dir:
        lock_fd = acquire_place_lock(lock_dir, os.path.basename(place.rstrip("/")))
        if lock_fd is None:
            return 0
    try:
        if active_check is not None and active_check():
            return 0
        if place_in_use(place, explicit_uid):
            return 0
        if cutoff is not None and place_has_fresh_activity(place, cutoff):
            return 0
        if not unmount_engine(place):
            return 0
        if active_check is not None and active_check():
            return 0
        if place_in_use(place, explicit_uid):
            return 0
        place_data = os.path.join(place, "data")
        upper = os.path.join(place, "engine-upper")
        wf_root = os.path.join(upper, "work-folders")
        state_dir = os.path.join(upper, "state")
        wf_records, protected, dirty_scan_err = work_folder_records(place_data, wf_root)
        has_dirty_wfs = dirty_scan_err or any(rec["verdict"] == "dirty" for rec in wf_records)
        freed = 0
        for rec in wf_records:
            if rec["verdict"] == "clean":
                freed += rm_tree_all(rec["host_path"])
                freed += rm_tree_all(rec["wf_dir"])
            elif rec["verdict"] == "missing":
                freed += rm_tree_all(rec["wf_dir"])
        dot = os.path.join(place_data, ".laterdog")
        preserve_state = False
        attachments_dir = os.path.join(dot, "attachments")
        if not overlaps_any(attachments_dir, protected):
            freed += rm_tree_all(attachments_dir)
        launch_dir = os.path.join(dot, "engine-launch")
        if not overlaps_any(launch_dir, protected):
            launch_freed, launch_keep = clean_engine_launch_dir(launch_dir)
            freed += launch_freed
            if launch_keep:
                preserve_state = True
        else:
            preserve_state = True
        providers_dir = os.path.join(dot, "providers")
        pst = place_lstat(providers_dir)
        if pst is not None:
            if stat.S_ISLNK(pst.st_mode) or not stat.S_ISDIR(pst.st_mode):
                if not overlaps_any(providers_dir, protected):
                    freed += rm_tree_all(providers_dir)
            elif overlaps_any(providers_dir, protected) or providers_has_uncheckpointed_transcripts(providers_dir, state_dir):
                preserve_state = True
            else:
                freed += rm_tree_all(providers_dir)
        for prune_dir in (
            os.path.join(dot, "task-workspaces"),
            os.path.join(dot, "workspaces"),
            dot,
            os.path.join(place_data, ".laterdog-owned-work"),
        ):
            if not overlaps_any(prune_dir, protected):
                prune_empty_tree(prune_dir)
        freed += rm_tree_contents(os.path.join(place, "tmp"))
        if not has_dirty_wfs and not preserve_state:
            freed += rm_tree_all(upper)
            freed += rm_tree_all(os.path.join(place, "engine-work"))
        else:
            for sub in DISPOSABLE_UPPER_DIRS:
                freed += rm_tree_all(os.path.join(upper, sub))
            if not has_dirty_wfs:
                freed += rm_tree_all(wf_root)
            freed += rm_tree_all(os.path.join(place, "engine-work"))
        return freed
    finally:
        if lock_fd is not None:
            try:
                os.close(lock_fd)
            except OSError:
                pass
`;

export const PYTHON_REST_PLACE_CLEAN = `${PYTHON_PLACE_CLEAN_LIB}
lock_dir = sys.argv[3] if len(sys.argv) > 3 and sys.argv[3] else "${PLACE_LOCKS}"
freed_bytes = clean_rested_place(sys.argv[1], None, int(sys.argv[2]), lock_dir)
print(freed_bytes // 1024)
`;

export const DOG_SCRATCH: readonly string[] = ["/var/tmp", "/dev/shm", "/run/lock"];

export const PYTHON_LEFTOVERS = `${PYTHON_PLACE_CLEAN_LIB}
place = sys.argv[1]
uid = int(sys.argv[2])
scratch = sys.argv[3:]
found = []
problems = []

def report(kind, path):
    found.append(kind + " " + path.replace(chr(10), " "))

def entries_under(root, skip):
    st = place_lstat(root)
    if st is None or root in skip:
        return
    if not stat.S_ISDIR(st.st_mode):
        yield root, st
        return
    def unread(error):
        if not isinstance(error, FileNotFoundError):
            problems.append(error.filename or root)
    for cur, dirs, files in os.walk(root, onerror=unread, followlinks=False):
        below = []
        for name in dirs:
            path = os.path.join(cur, name)
            here = place_lstat(path)
            if path in skip or here is None:
                continue
            if stat.S_ISLNK(here.st_mode):
                yield path, here
            else:
                below.append(name)
        dirs[:] = below
        for name in files:
            path = os.path.join(cur, name)
            here = place_lstat(path)
            if path not in skip and here is not None:
                yield path, here

def carries_data(st):
    return stat.S_ISREG(st.st_mode) or stat.S_ISLNK(st.st_mode)

if os.path.isdir(place):
    data = os.path.join(place, "data")
    upper = os.path.join(place, "engine-upper")
    inside = lambda path: "/data" + path[len(data):]
    records, protected, unread_folders = work_folder_records(data, os.path.join(upper, "work-folders"))
    if unread_folders:
        problems.append(os.path.join(upper, "work-folders"))
    skip = set()
    for record in records:
        if record["verdict"] == "dirty":
            report("folder", record["logical"] or record["wf_dir"])
        if record["host_path"] and record["verdict"] in ("clean", "dirty"):
            skip.add(record["host_path"])
    dot = os.path.join(data, ".laterdog")
    attachments = os.path.join(dot, "attachments")
    launch = os.path.join(dot, "engine-launch")
    providers = os.path.join(dot, "providers")
    if not overlaps_any(attachments, protected):
        skip.add(attachments)
    if not overlaps_any(launch, protected):
        recovery = os.path.join(launch, ".transcript-recovery")
        parked = place_lstat(recovery)
        if parked is not None and (not stat.S_ISDIR(parked.st_mode) or os.listdir(recovery)):
            report("transcript", inside(recovery))
        skip.add(launch)
    if not overlaps_any(providers, protected):
        here = place_lstat(providers)
        if here is not None and stat.S_ISDIR(here.st_mode) and providers_has_uncheckpointed_transcripts(providers, os.path.join(upper, "state")):
            report("transcript", inside(providers))
        skip.add(providers)
    for path, st in entries_under(data, skip):
        if carries_data(st):
            report("file", inside(path))
    policies = os.path.join(place, "browser-policies")
    if os.path.isdir(policies):
        for name in os.listdir(policies):
            if name not in ("laterdog.json", "laterdog-egress.json"):
                report("file", "/etc/chromium/policies/managed/" + name)

for root in scratch:
    for path, st in entries_under(root, set()):
        if st.st_uid == uid and carries_data(st):
            report("file", path)

for problem in problems:
    print("unread " + problem)
for line in found[:50]:
    print(line)
print("done " + str(len(found) + len(problems)))
`;

export function leftoversScript(dog: string, uid: number, paths: { places?: string; scratch?: readonly string[]; owner?: number } = {}): string {
  if (!DOG_ID.test(dog) || !Number.isSafeInteger(uid) || uid < FIRST_DOG_UID) return "echo refused";
  const place = `${checkedPath(paths.places ?? PLACES, "places")}/${dog}`;
  const scratch = (paths.scratch ?? DOG_SCRATCH).map((path) => `'${checkedPath(path, "scratch")}'`);
  return `python3 -I -c '${PYTHON_LEFTOVERS.replace(/'/g, "'\\''")}' '${place}' '${paths.owner ?? uid}' ${scratch.join(" ")}`;
}

export interface Leftover { kind: "file" | "folder" | "transcript" | "unread"; path: string }

export function readLeftovers(out: string | undefined): { found: Leftover[]; count: number } | undefined {
  const lines = (out ?? "").split("\n").filter(Boolean);
  const done = /^done (\d+)$/.exec(lines.at(-1) ?? "");
  if (!done) return undefined;
  const found = lines.flatMap((line) => {
    const said = /^(file|folder|transcript|unread) (.+)$/.exec(line);
    return said ? [{ kind: said[1] as Leftover["kind"], path: said[2]! }] : [];
  });
  return { found, count: Number(done[1]) };
}
