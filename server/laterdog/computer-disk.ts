export interface DiskLimits {
  tidyPercent: number;
  warnPercent: number;
  idleMinutes: number;
  urgentIdleMinutes: number;
  savedBefore?: number;
}

export const DISK_LIMITS: DiskLimits = { tidyPercent: 75, warnPercent: 85, idleMinutes: 60, urgentIdleMinutes: 5 };
export const DISK_REPORT = "<<laterdog-disk>>";
export const DISK_KEEP_MARKER = ".laterdog-keep";

export interface DiskReport {
  percent: number;
  removed: string[];
  later?: true;
  unseeded?: true;
}

const SOURCE = `
import json, math, os, shutil, subprocess, sys, time
given = json.loads(sys.argv[1])
tidy = float(sys.argv[2])
idle = float(sys.argv[3]) * 60
urgent = float(sys.argv[6])
brief = float(sys.argv[7]) * 60
home = os.path.realpath(os.path.expanduser("~"))
keep = [os.path.realpath(os.path.join(home, path)) for path in given]
locks = ("pnpm-lock.yaml", "package-lock.json", "yarn.lock", "bun.lock", "bun.lockb", "npm-shrinkwrap.json")
outputs = ("node_modules", ".next", ".open-next", ".turbo", "target")
downloads = (".npm/_cacache", ".cache/pip", ".cache/uv", ".cache/yarn", ".cache/go-build", ".cache/pnpm", ".cache/node-gyp", ".local/share/pnpm/store")
scarce = (".cache/ms-playwright",)
tools = (".git", ".cache", ".npm", ".nvm", ".rustup", ".cargo", ".local", ".config", ".venv", ".laterdog-engine")

def disk():
    s = os.statvfs(home)
    used = s.f_blocks - s.f_bfree
    total = used + s.f_bavail
    return (100.0 * used / total if total else 0.0), total * s.f_frsize

def booted():
    try:
        with open("/proc/1/stat") as one, open("/proc/stat") as kernel:
            ticks = int(one.read().rsplit(")", 1)[1].split()[19])
            start = next(int(line.split()[1]) for line in kernel if line.startswith("btime"))
        return int(start + ticks / os.sysconf("SC_CLK_TCK")) + 3
    except (OSError, ValueError, IndexError, StopIteration):
        return 0

since = int(float(sys.argv[5])) if sys.argv[5] else booted()
record = os.path.join(home, ".laterdog-disk-held")

def held_before():
    try:
        with open(record) as stored:
            rows = [[int(boot), int(size)] for boot, size in json.load(stored)]
    except (OSError, ValueError, TypeError):
        rows = []
    if not rows or rows[-1][0] != since:
        rows.append([since, 0])
    return rows[-2:]

def weigh(folder):
    total = held = 0
    for root, _, files in os.walk(folder):
        for name in files:
            try:
                s = os.lstat(os.path.join(root, name))
            except OSError:
                continue
            if s.st_nlink == 1:
                total += s.st_blocks * 512
                if s.st_ctime < since:
                    held += s.st_blocks * 512
    return total, held

def saved(path):
    try:
        return os.lstat(path).st_ctime < since
    except OSError:
        return False

def within(path, folder):
    return path == folder or path.startswith(folder + os.sep)

def processes():
    mine = (str(os.getpid()), str(os.getppid()))
    try:
        return ["/proc/" + pid for pid in os.listdir("/proc") if pid.isdigit() and pid not in mine]
    except OSError:
        return []

def arguments(process):
    try:
        with open(process + "/cmdline", "rb") as given:
            return given.read().decode(errors="replace").split("\\0")
    except OSError:
        return []

def in_use(folder):
    for process in processes():
        links = [process + "/cwd", process + "/exe"]
        try:
            links += [process + "/fd/" + name for name in os.listdir(process + "/fd")]
        except OSError:
            pass
        paths = [part for part in arguments(process) if part.startswith("/")]
        for link in links:
            try:
                paths.append(os.readlink(link))
            except OSError:
                pass
        try:
            with open(process + "/maps", errors="replace") as maps:
                paths += [line[line.index("/"):].rstrip("\\n") for line in maps if "/" in line]
        except OSError:
            pass
        if any(within(path, folder) for path in paths):
            return True
    return False

def installing():
    return any(os.path.basename(part).startswith("pnpm") for process in processes() for part in arguments(process)[:3])

def linked(store):
    try:
        return any(name == "links" or os.path.isdir(os.path.join(store, name, "links")) for name in os.listdir(store))
    except OSError:
        return True

def checkout(folder):
    while folder != home and folder != os.path.dirname(folder):
        if os.path.exists(os.path.join(folder, ".git")):
            return True
        folder = os.path.dirname(folder)
    return False

def built(project, files):
    if "package.json" not in files:
        return False
    try:
        with open(os.path.join(project, "package.json")) as given:
            if "build" not in (json.load(given).get("scripts") or {}):
                return False
        return subprocess.run(["git", "-C", project, "check-ignore", "-q", "dist"], capture_output=True, timeout=20).returncode == 0
    except (OSError, ValueError, TypeError, AttributeError, subprocess.SubprocessError):
        return False

def locked(folder):
    while True:
        if any(os.path.isfile(os.path.join(folder, name)) for name in locks):
            return True
        if folder == home or folder == os.path.dirname(folder) or os.path.exists(os.path.join(folder, ".git")):
            return False
        folder = os.path.dirname(folder)

def rebuildable(project, name, files):
    if name == "dist":
        return True
    if name == "node_modules":
        return "package.json" in files and locked(project)
    if name == "target":
        return "Cargo.toml" in files
    return "package.json" in files

def committed(project, name):
    try:
        asked = subprocess.run(["git", "-C", project, "ls-files", "--", name], capture_output=True, timeout=20, env=dict(os.environ, LC_ALL="C"))
    except (OSError, subprocess.SubprocessError):
        return True
    if asked.returncode == 0:
        return bool(asked.stdout.strip())
    return b"not a git repository" not in asked.stderr

def top(project):
    folder = base = project
    while folder != home and folder != os.path.dirname(folder):
        if any(os.path.isfile(os.path.join(folder, name)) for name in locks):
            base = folder
        if os.path.exists(os.path.join(folder, ".git")):
            return folder
        folder = os.path.dirname(folder)
    return base

def touched(project, path):
    latest = 0.0
    base = top(project)
    for candidate in (path, project, base, os.path.join(base, ".git", "index"), os.path.join(base, ".git", "HEAD")):
        try:
            latest = max(latest, os.lstat(candidate).st_mtime)
        except OSError:
            pass
    return latest

percent, size = disk()
removed = []
rows = held_before()
waiting = sum(row[1] for row in rows)
later = 0
freed = 0

def remove(path):
    global freed, later
    total, held = weigh(path)
    freed += total
    later += held
    shutil.rmtree(path, ignore_errors=True)
    removed.append(os.path.relpath(path, home))

if percent >= tidy:
    excess = (percent - tidy) / 100.0 * size
    short_of = (percent - urgent) / 100.0 * size
    found = []
    stores = [os.path.join(home, ".local/share/pnpm/store")]
    for root, folders, files in os.walk(home):
        if ".laterdog-keep" in files:
            folders[:] = []
            continue
        hidden = any(part.startswith(".") and part != "." for part in os.path.relpath(root, home).split(os.sep))
        for name in list(folders):
            path = os.path.join(root, name)
            if os.path.islink(path):
                folders.remove(name)
            elif name == ".pnpm-store":
                folders.remove(name)
                stores.append(path)
            elif name in outputs or (name == "dist" and built(root, files)):
                folders.remove(name)
                if rebuildable(root, name, files) and (not hidden or checkout(root)):
                    found.append((saved(path), touched(root, path), root, name, path))
            elif name in tools:
                folders.remove(name)
    caches = [os.path.join(home, relative) for relative in downloads + (scarce if percent >= urgent else ())]
    for path in caches + stores[1:]:
        if not os.path.isdir(path) or os.path.realpath(path) != path or in_use(path):
            continue
        if path in stores and (linked(path) or installing()):
            continue
        remove(path)
    now = time.time()
    deadline = now + 30
    for stuck, used_at, project, name, path in sorted(found):
        if freed + (waiting if stuck else 0) >= excess or time.time() >= deadline:
            break
        recent = now - used_at < idle
        if recent and (now - used_at < brief or freed - later >= short_of):
            continue
        if any(within(project, folder) or within(folder, project) for folder in keep):
            continue
        if os.path.exists(os.path.join(path, ".laterdog-keep")) or committed(project, name):
            continue
        total, held = weigh(path)
        if held * 2 > total and (recent or freed + waiting >= excess):
            continue
        if not os.path.isdir(path) or time.time() - os.path.getmtime(path) < (brief if recent else idle) or in_use(top(project)):
            continue
        remove(path)
    percent, size = disk()
rows[-1][1] += later
try:
    with open(record, "w") as stored:
        json.dump(rows, stored)
except OSError:
    pass
print(sys.argv[4], json.dumps({"percent": math.ceil(percent), "removed": removed, "later": later > 0}))
`;

const quoted = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

export function computerDiskScript(keep: string[], limits: DiskLimits = DISK_LIMITS): string {
  const args = [JSON.stringify(keep), String(limits.tidyPercent), String(limits.idleMinutes), DISK_REPORT, String(limits.savedBefore ?? ""), String(limits.warnPercent), String(limits.urgentIdleMinutes)];
  return `python3 -I -c ${quoted(SOURCE)} ${args.map(quoted).join(" ")}`;
}

export function readDiskReport(text: string): DiskReport | null {
  const line = text.split("\n").find((candidate) => candidate.startsWith(`${DISK_REPORT} `));
  if (!line) return null;
  try {
    const { percent, removed, later } = JSON.parse(line.slice(DISK_REPORT.length + 1)) as Partial<DiskReport>;
    return typeof percent === "number" && Array.isArray(removed) ? { percent, removed: removed.map(String), ...(later ? { later: true } : {}) } : null;
  } catch {
    return null;
  }
}

export function bothDiskReports(before: DiskReport | undefined, after: DiskReport | undefined): DiskReport | undefined {
  if (!before || !after) return after ?? before;
  return { percent: after.percent, removed: [...before.removed, ...after.removed], ...(before.later || after.later ? { later: true } : {}), ...(before.unseeded || after.unseeded ? { unseeded: true } : {}) };
}

export function diskNote(report: DiskReport, limits: DiskLimits = DISK_LIMITS): string {
  const notes: string[] = [];
  const named = report.removed.slice(0, 10).join(", ");
  const more = report.removed.length > 10 ? ` and ${report.removed.length - 10} more` : "";
  if (report.removed.length) {
    notes.push(`Your cloud computer's disk was getting full, so download caches and folders that can be rebuilt were removed: ${named}${more}. Reinstall or rebuild before using those projects. An empty ${DISK_KEEP_MARKER} file in a project keeps its folders.`);
  }
  if (report.unseeded) {
    notes.push("Installed packages were not copied from an earlier folder, because the disk is filling. Install them here if the command needs them.");
  }
  if (report.later) {
    notes.push("Some of that had been saved at an earlier sleep, so its space comes back only after this computer has slept twice.");
  }
  if (report.percent >= limits.warnPercent) {
    notes.push(`Its disk is ${report.percent}% full, and a full disk refuses every command. Reuse one checkout per project instead of making copies, and delete build output you are done with.`);
  }
  return notes.join(" ");
}
