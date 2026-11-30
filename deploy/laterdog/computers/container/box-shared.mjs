import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const SHARED = "/opt/box-shared";
export const SHARED_NPM = join(SHARED, "npm");
export const SHARED_BIN = join(SHARED, "bin");
const SHARED_LIST = join(SHARED, "installed.json");
const LOGINS_FILE = "/var/lib/laterdog/shared-logins.json";

export const SHARED_TOOLS = {
  apt: ["jq", "ripgrep", "fd-find", "bat", "tree", "htop", "sqlite3", "ffmpeg", "imagemagick", "poppler-utils", "pandoc", "graphviz", "tesseract-ocr", "unzip", "zip", "p7zip-full", "gh", "git-lfs", "httpie", "shellcheck", "rsync", "wget", "postgresql-client", "redis-tools", "default-mysql-client", "yq", "csvkit", "exiftool", "qpdf", "ghostscript"],
  npm: ["typescript", "tsx", "prettier", "eslint", "pnpm", "yarn", "wrangler", "http-server", "serve", "nodemon", "ts-node", "@biomejs/biome", "@anthropic-ai/claude-code"],
};

export const SITE = /^(?=.{4,253}$)(?!-)[a-z0-9-]{1,63}(?:\.(?!-)[a-z0-9-]{1,63})+$/;

export function checkTools(manager, packages) {
  const allowed = SHARED_TOOLS[manager];
  if (!allowed) return `Shared tools come from ${Object.keys(SHARED_TOOLS).join(" or ")}.`;
  if (!Array.isArray(packages) || packages.length === 0 || packages.length > 10) return "Name one to ten packages.";
  const refused = packages.filter((name) => typeof name !== "string" || !allowed.includes(name));
  return refused.length ? `Not on the shared list for ${manager}: ${refused.join(", ")}. Shared: ${allowed.join(", ")}. A dog can still install anything into its own home with apt-get.` : null;
}

export function checkSite(site) {
  return typeof site === "string" && SITE.test(site) && !site.endsWith(".") ? null : "Name one site by its domain, for example github.com.";
}

const exec = (command, args, options = {}) => new Promise((resolve) => execFile(command, args, { timeout: 600_000, maxBuffer: 16 * 1024 * 1024, ...options }, (error, stdout, stderr) => resolve({ ok: !error, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") })));





export function installedTools() {
  try { return JSON.parse(readFileSync(SHARED_LIST, "utf8")); } catch { return { apt: [], npm: [] }; }
}

function seal() {
  return exec("sh", ["-c", `chown -R -h 0:0 '${SHARED}' && chmod -R go-w,a+rX '${SHARED}'`]);
}

async function installApt(packages) {
  const done = await exec("apt-get", ["install", "-y", "-q", "--no-install-recommends", ...packages], { env: { ...process.env, DEBIAN_FRONTEND: "noninteractive" } });
  if (!done.ok) return { ok: false, error: done.stderr.trim().split("\n").filter((line) => !line.startsWith("W:")).slice(-3).join(" ") || "apt could not install the packages" };
  return { ok: true, unpacked: packages };
}

async function installNpm(packages) {
  mkdirSync(SHARED_NPM, { recursive: true });
  const done = await exec("npm", ["install", "-g", "--no-fund", "--no-audit", "--prefix", SHARED_NPM, ...packages], { env: { ...process.env, npm_config_update_notifier: "false" } });
  if (!done.ok) return { ok: false, error: done.stderr.trim().split("\n").slice(-3).join(" ") || "npm could not install the packages" };
  mkdirSync(SHARED_BIN, { recursive: true });
  const bin = join(SHARED_NPM, "bin");
  if (existsSync(bin)) for (const name of readdirSync(bin)) {
    const link = join(SHARED_BIN, name);
    rmSync(link, { force: true });
    symlinkSync(join(bin, name), link);
  }
  return { ok: true, unpacked: packages };
}

export async function installShared(manager, packages) {
  const refused = checkTools(manager, packages);
  if (refused) return { ok: false, status: 400, error: refused };
  mkdirSync(SHARED, { recursive: true });
  const outcome = manager === "apt" ? await installApt(packages) : await installNpm(packages);
  await seal();
  if (!outcome.ok) return { ...outcome, status: 502 };
  const list = installedTools();
  list[manager] = [...new Set([...(list[manager] ?? []), ...packages])].sort();
  writeFileSync(SHARED_LIST, JSON.stringify(list), { mode: 0o644 });
  return { ok: true, manager, packages, unpacked: outcome.unpacked, installed: list };
}

export const COPY_COOKIES = String.raw`
import json, os, shutil, sqlite3, sys, tempfile
source, site, targets = sys.argv[1], sys.argv[2], json.loads(sys.argv[3])
def cookies(profile):
    for rel in ("Default/Network/Cookies", "Default/Cookies"):
        path = os.path.join(profile, rel)
        if os.path.isfile(path):
            return path
    return None
def matching(where):
    return where + " (host_key = ? OR host_key = ? OR host_key LIKE ?)", (site, "." + site, "%." + site)
src = cookies(source)
if not src:
    print(json.dumps({"error": "no_cookies"})); sys.exit(3)
work = tempfile.mkdtemp()
try:
    copy = os.path.join(work, "Cookies")
    shutil.copy2(src, copy)
    for extra in ("-wal", "-journal"):
        if os.path.exists(src + extra):
            shutil.copy2(src + extra, copy + extra)
    con = sqlite3.connect(copy)
    con.execute("PRAGMA wal_checkpoint(FULL)")
    columns = [row[1] for row in con.execute("PRAGMA table_info(cookies)")]
    clause, args = matching("WHERE")
    rows = con.execute("SELECT " + ",".join(columns) + " FROM cookies " + clause, args).fetchall()
    con.close()
    if not rows:
        print(json.dumps({"error": "not_signed_in"})); sys.exit(4)
    copied = {}
    for target in targets:
        profile, uid = target["profile"], int(target["uid"])
        dest = cookies(profile)
        if not dest:
            dest = os.path.join(profile, "Default", "Network", "Cookies")
            os.makedirs(os.path.dirname(dest), exist_ok=True)
            shutil.copy2(copy, dest)
            fresh = sqlite3.connect(dest)
            clause, args = matching("WHERE NOT")
            fresh.execute("DELETE FROM cookies " + clause, args)
            fresh.commit(); fresh.close()
        else:
            con = sqlite3.connect(dest)
            have = [row[1] for row in con.execute("PRAGMA table_info(cookies)")]
            shared = [name for name in columns if name in have]
            clause, args = matching("WHERE")
            con.execute("DELETE FROM cookies " + clause, args)
            index = [columns.index(name) for name in shared]
            con.executemany("INSERT OR REPLACE INTO cookies (" + ",".join(shared) + ") VALUES (" + ",".join("?" * len(shared)) + ")", [tuple(row[i] for i in index) for row in rows])
            con.commit(); con.close()
        if os.geteuid() == 0:
            for root, dirs, files in os.walk(os.path.join(profile, "Default")):
                for name in dirs + files:
                    os.lchown(os.path.join(root, name), uid, uid)
            os.lchown(os.path.join(profile, "Default"), uid, uid)
            os.lchown(profile, uid, uid)
        copied[os.path.basename(os.path.dirname(profile))] = len(rows)
    print(json.dumps({"cookies": len(rows), "copied": copied}))
finally:
    shutil.rmtree(work, ignore_errors=True)
`;

export function sharedLogins() {
  try { return JSON.parse(readFileSync(LOGINS_FILE, "utf8")); } catch { return {}; }
}

export function rememberLogin(site, from) {
  const logins = sharedLogins();
  logins[site] = from;
  mkdirSync("/var/lib/laterdog", { recursive: true });
  writeFileSync(LOGINS_FILE, JSON.stringify(logins), { mode: 0o600 });
  chmodSync(LOGINS_FILE, 0o600);
}

export async function copyCookies(sourceProfile, site, targets) {
  const done = await exec("python3", ["-I", "-c", COPY_COOKIES, sourceProfile, site, JSON.stringify(targets)], { timeout: 120_000 });
  let body = {};
  try { body = JSON.parse(done.stdout.trim().split("\n").at(-1) || "{}"); } catch {}
  return done.ok ? { ok: true, ...body } : { ok: false, error: body.error ?? (done.stderr.trim().split("\n").at(-1) || "copy_failed") };
}
