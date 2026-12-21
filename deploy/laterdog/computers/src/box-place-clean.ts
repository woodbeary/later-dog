import { BOX_PROFILES, ENTER_DOG, FIRST_DOG_UID, PLACES, boxHome } from "./box-machine";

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
  paths: { profiles?: string; places?: string } = {},
): string {
  if (!DOG_ID.test(dog) || !Number.isSafeInteger(uid) || uid < FIRST_DOG_UID) return "exit 0";
  const profiles = checkedPath(paths.profiles ?? BOX_PROFILES, "profiles");
  const places = checkedPath(paths.places ?? PLACES, "places");
  const place = `${places}/${dog}`;
  const home = paths.profiles ? `${profiles}/${dog}/home` : boxHome(dog);
  const inner = WORK_FOLDER_FLUSH_COMMAND.replace(/'/g, "'\\''");
  return [
    "set -u",
    `d='${place}/engine-upper/work-folders'`,
    `[ -d "$d" ] && mountpoint -q '${place}/engine' && [ -e '/run/netns/ldbox${uid}' ] && ! pgrep -U ${uid} >/dev/null 2>&1 || exit 0`,
    `compgen -G "$d/*/grant.json" >/dev/null || exit 0`,
    `exec env HOME='${home}' USER=dog LOGNAME=dog SHELL=/bin/bash LANG=C.UTF-8 TZ=UTC NO_AT_BRIDGE=1 LATERDOG_BOX_DOG='${dog}' LATERDOG_CWD='${home}' '${ENTER_DOG}' '${dog}' '${uid}' bash -c '${inner}'`,
  ].join("\n");
}

export const PYTHON_PLACE_CLEAN_LIB = `import hashlib, json, os, re, stat, subprocess, sys

FIRST_DOG_UID = ${FIRST_DOG_UID}
HEX64 = re.compile(r"^[0-9a-f]{64}$")
EPHEMERAL_DATA_DIRS = ("engine-launch", "attachments", "providers")
DISPOSABLE_UPPER_DIRS = ("cli", "relay", "fs-tools", "run", "locks")

def place_lstat(path):
    try:
        return os.lstat(path)
    except OSError:
        return None

def rm_tree_all(root):
    st = place_lstat(root)
    if st is None:
        return 0
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
        try:
            os.unlink(root)
            return st.st_size if stat.S_ISREG(st.st_mode) else 0
        except OSError:
            return 0
    freed = 0
    for cur, dirs, files in os.walk(root, topdown=False, followlinks=False):
        for name in files:
            p = os.path.join(cur, name)
            fst = place_lstat(p)
            if fst is None:
                continue
            try:
                os.unlink(p)
                if stat.S_ISREG(fst.st_mode):
                    freed += fst.st_size
            except OSError:
                pass
        for name in dirs:
            p = os.path.join(cur, name)
            dst = place_lstat(p)
            if dst is None:
                continue
            try:
                if stat.S_ISLNK(dst.st_mode):
                    os.unlink(p)
                else:
                    os.rmdir(p)
            except OSError:
                pass
    try:
        os.rmdir(root)
    except OSError:
        pass
    return freed

def rm_tree_contents(root):
    st = place_lstat(root)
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
    st = place_lstat(root)
    if st is None or not stat.S_ISDIR(st.st_mode):
        return
    for cur, dirs, _ in os.walk(root, topdown=False, followlinks=False):
        for name in dirs:
            p = os.path.join(cur, name)
            dst = place_lstat(p)
            if dst is not None and stat.S_ISDIR(dst.st_mode):
                try:
                    os.rmdir(p)
                except OSError:
                    pass
    try:
        os.rmdir(root)
    except OSError:
        pass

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

def verify_clean_workfolder(wf_dir, place_data):
    grant_file = os.path.join(wf_dir, "grant.json")
    try:
        with open(grant_file, "r", encoding="utf-8") as fh:
            binding = json.load(fh)
    except (OSError, ValueError):
        return "dirty", None
    if not isinstance(binding, dict):
        return "dirty", None
    logical = binding.get("path")
    grant = binding.get("grant")
    if not isinstance(logical, str) or not isinstance(grant, dict):
        return "dirty", None
    if not logical.startswith("/data/") or os.path.normpath(logical) != logical:
        return "dirty", None
    if hashlib.sha256(logical.encode("utf-8")).hexdigest() != os.path.basename(wf_dir):
        return "dirty", None
    rel = logical[len("/data/"):]
    host_path, exists = no_symlink_host_path(place_data, rel)
    if host_path is None:
        return "dirty", None
    if os.path.exists(os.path.join(wf_dir, "rebuilding.json")) or os.path.exists(os.path.join(wf_dir, "release.json")):
        return "dirty", host_path if exists else None
    if not exists:
        return "missing", None
    checked_file = os.path.join(wf_dir, "checked.json")
    try:
        with open(checked_file, "r", encoding="utf-8") as fh:
            checked = json.load(fh)
    except (OSError, ValueError):
        return "dirty", host_path
    if not isinstance(checked, dict) or checked.get("version") != 1:
        return "dirty", host_path
    if checked.get("uri") != grant.get("baseUrl") or checked.get("guest") != grant.get("guestId"):
        return "dirty", host_path
    root_id = checked.get("rootId")
    files_list = checked.get("files")
    if not isinstance(root_id, str) or not isinstance(files_list, list):
        return "dirty", host_path
    root_st = place_lstat(host_path)
    if root_st is None or not stat.S_ISDIR(root_st.st_mode):
        return "dirty", host_path
    if f"{root_st.st_dev}:{root_st.st_ino}" != root_id:
        return "dirty", host_path
    expected = {}
    for item in files_list:
        if not isinstance(item, dict):
            return "dirty", host_path
        entry = item.get("entry")
        stamp = item.get("stamp")
        if not isinstance(entry, dict) or not isinstance(entry.get("path"), str) or not isinstance(stamp, str):
            return "dirty", host_path
        path = entry["path"]
        if path in expected:
            return "dirty", host_path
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
            return "dirty", host_path
        for entry in entries:
            child_rel = entry.name if not rel_dir else rel_dir + "/" + entry.name
            child_abs = entry.path
            st = place_lstat(child_abs)
            if st is None:
                return "dirty", host_path
            if not rel_dir and entry.name in aliases:
                if not stat.S_ISLNK(st.st_mode):
                    return "dirty", host_path
                try:
                    if os.readlink(child_abs) != aliases[entry.name]:
                        return "dirty", host_path
                except OSError:
                    return "dirty", host_path
                continue
            st_str = f"{st.st_dev}:{st.st_ino}:{st.st_size}:{st.st_mode}:{st.st_mtime_ns}:{st.st_ctime_ns}"
            if expected.get(child_rel) != st_str:
                return "dirty", host_path
            matched += 1
            if stat.S_ISDIR(st.st_mode):
                stack.append((child_rel, child_abs))
    if matched != len(expected):
        return "dirty", host_path
    return "clean", host_path

def overlaps_any(path, protected):
    p = path.rstrip("/")
    for other in protected:
        o = other.rstrip("/")
        if p == o or p.startswith(o + "/") or o.startswith(p + "/"):
            return True
    return False

def clean_rested_place(place, cutoff=None, explicit_uid=None):
    st = place_lstat(place)
    if st is None or not stat.S_ISDIR(st.st_mode):
        return 0
    if place_in_use(place, explicit_uid):
        return 0
    if cutoff is not None and place_has_fresh_activity(place, cutoff):
        return 0
    if not unmount_engine(place):
        return 0
    if place_in_use(place, explicit_uid):
        return 0
    place_data = os.path.join(place, "data")
    upper = os.path.join(place, "engine-upper")
    wf_root = os.path.join(upper, "work-folders")
    clean_wfs = []
    missing_wfs = []
    dirty_wfs = []
    protected = set()
    if os.path.isdir(wf_root) and not os.path.islink(wf_root):
        try:
            wf_entries = list(os.scandir(wf_root))
        except OSError:
            wf_entries = []
            dirty_wfs.append((wf_root, None))
        for entry in wf_entries:
            if not HEX64.match(entry.name) or entry.is_symlink() or not entry.is_dir(follow_symlinks=False):
                continue
            verdict, host_path = verify_clean_workfolder(entry.path, place_data)
            if verdict == "clean":
                clean_wfs.append((entry.path, host_path))
            elif verdict == "missing":
                missing_wfs.append(entry.path)
            else:
                dirty_wfs.append((entry.path, host_path))
                if host_path:
                    protected.add(host_path)
    freed = 0
    for wf_dir, host_path in clean_wfs:
        freed += rm_tree_all(host_path)
        freed += rm_tree_all(wf_dir)
    for wf_dir in missing_wfs:
        freed += rm_tree_all(wf_dir)
    dot = os.path.join(place_data, ".laterdog")
    for name in EPHEMERAL_DATA_DIRS:
        target = os.path.join(dot, name)
        if not overlaps_any(target, protected):
            freed += rm_tree_all(target)
    for prune_dir in (
        os.path.join(dot, "task-workspaces"),
        os.path.join(dot, "workspaces"),
        dot,
        os.path.join(place_data, ".laterdog-owned-work"),
    ):
        if not overlaps_any(prune_dir, protected):
            prune_empty_tree(prune_dir)
    freed += rm_tree_contents(os.path.join(place, "tmp"))
    if not dirty_wfs:
        freed += rm_tree_all(upper)
        freed += rm_tree_all(os.path.join(place, "engine-work"))
    else:
        for sub in DISPOSABLE_UPPER_DIRS:
            freed += rm_tree_all(os.path.join(upper, sub))
        freed += rm_tree_all(os.path.join(place, "engine-work"))
    return freed
`;

export const PYTHON_REST_PLACE_CLEAN = `${PYTHON_PLACE_CLEAN_LIB}
freed_bytes = clean_rested_place(sys.argv[1], None, int(sys.argv[2]))
print(freed_bytes // 1024)
`;
