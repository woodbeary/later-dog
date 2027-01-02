export interface DiskLimits {
  tidyPercent: number;
  warnPercent: number;
  idleMinutes: number;
  savedBefore?: number;
}

export const DISK_LIMITS: DiskLimits = { tidyPercent: 75, warnPercent: 85, idleMinutes: 60 };
export const DISK_REPORT = "<<laterdog-disk>>";
export const DISK_KEEP_MARKER = ".laterdog-keep";

export interface DiskReport {
  percent: number;
  removed: string[];
  later?: true;
}

const SOURCE = `
import json, math, os, shutil, subprocess, sys, time
given = json.loads(sys.argv[1])
tidy = float(sys.argv[2])
idle = float(sys.argv[3]) * 60
home = os.path.realpath(os.path.expanduser("~"))
keep = [os.path.realpath(os.path.join(home, path)) for path in given]
locks = ("pnpm-lock.yaml", "package-lock.json", "yarn.lock", "bun.lock", "bun.lockb", "npm-shrinkwrap.json")
outputs = ("node_modules", ".next", ".open-next", ".turbo", "target")
downloads = (".npm/_cacache", ".cache/pip", ".cache/uv", ".cache/yarn", ".cache/go-build")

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

def busy():
    folders = []
    try:
        pids = [pid for pid in os.listdir("/proc") if pid.isdigit()]
    except OSError:
        return folders
    for pid in pids:
        try:
            folders.append(os.readlink("/proc/" + pid + "/cwd"))
        except OSError:
            pass
    return folders

def locked(folder):
    while True:
        if any(os.path.isfile(os.path.join(folder, name)) for name in locks):
            return True
        if folder == home or folder == os.path.dirname(folder) or os.path.exists(os.path.join(folder, ".git")):
            return False
        folder = os.path.dirname(folder)

def rebuildable(project, name, files):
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
if percent >= tidy:
    excess = (percent - tidy) / 100.0 * size
    freed = 0
    for relative in downloads:
        path = os.path.join(home, relative)
        if os.path.isdir(path) and os.path.realpath(path) == path:
            total, held = weigh(path)
            freed += total
            later += held
            shutil.rmtree(path, ignore_errors=True)
            removed.append(relative)
    found = []
    for root, folders, files in os.walk(home):
        if ".laterdog-keep" in files:
            folders[:] = []
            continue
        for name in list(folders):
            path = os.path.join(root, name)
            if name in outputs:
                folders.remove(name)
                if not os.path.islink(path) and rebuildable(root, name, files):
                    found.append((saved(path), touched(root, path), root, name, path))
            elif name.startswith(".") or os.path.islink(path):
                folders.remove(name)
    now = time.time()
    deadline = now + 30
    for stuck, used_at, project, name, path in sorted(found):
        if freed + (waiting if stuck else 0) >= excess or time.time() >= deadline:
            break
        if now - used_at < idle:
            continue
        if any(within(project, folder) or within(folder, project) for folder in keep):
            continue
        if os.path.exists(os.path.join(path, ".laterdog-keep")) or committed(project, name):
            continue
        total, held = weigh(path)
        if held * 2 > total and freed + waiting >= excess:
            continue
        if not os.path.isdir(path) or time.time() - os.path.getmtime(path) < idle or any(within(folder, top(project)) for folder in busy()):
            continue
        freed += total
        later += held
        shutil.rmtree(path, ignore_errors=True)
        removed.append(os.path.relpath(path, home))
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
  const args = [JSON.stringify(keep), String(limits.tidyPercent), String(limits.idleMinutes), DISK_REPORT, String(limits.savedBefore ?? "")];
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
  return { percent: after.percent, removed: [...before.removed, ...after.removed], ...(before.later || after.later ? { later: true } : {}) };
}

export function diskNote(report: DiskReport, limits: DiskLimits = DISK_LIMITS): string {
  const notes: string[] = [];
  const named = report.removed.slice(0, 10).join(", ");
  const more = report.removed.length > 10 ? ` and ${report.removed.length - 10} more` : "";
  if (report.removed.length) {
    notes.push(`Your cloud computer's disk was getting full, so folders that can be rebuilt were removed from idle projects: ${named}${more}. Reinstall or rebuild before using those projects. An empty ${DISK_KEEP_MARKER} file in a project keeps its folders.`);
  }
  if (report.later) {
    notes.push("Some of that had been saved at an earlier sleep, so its space comes back only after this computer has slept twice.");
  }
  if (report.percent >= limits.warnPercent) {
    notes.push(`Its disk is ${report.percent}% full, and a full disk refuses every command. Reuse one checkout per project instead of making copies, and delete build output you are done with.`);
  }
  return notes.join(" ");
}
