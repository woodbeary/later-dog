import { spawn, execFile, execFileSync } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, chownSync, createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { pipeline } from "node:stream/promises";
import { createServer } from "node:http";
import { hostname, networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { SHARED_BIN, checkSite, copyCookies, installShared, installedTools, rememberLogin, sharedLogins } from "./box-shared.mjs";

const PORT = Number(process.env.LATERDOG_BOX_PORT || 7070);
const MAX_DESKTOPS = Number(process.env.LATERDOG_BOX_DESKTOPS || 6);
const IDLE_MS = Number(process.env.LATERDOG_BOX_IDLE_SECONDS || 900) * 1000;
const GEOMETRY = process.env.DESKTOP_GEOMETRY || "1280x800";
const PROFILES = process.env.LATERDOG_BOX_PROFILES || "/home/dog/box";
const DOG = /^[\w-]{1,64}$/;
const ENTER_DOG = "/usr/local/lib/laterdog/enter-dog";
const ENGINE_ROOT = "/home/dog/.laterdog-engine";
const X_AUTH = "/run/laterdog/x";
const X_SOCKETS = "/run/laterdog/x11";
const DOG_NETWORK = "10.201.0.0/16";
const dogNet = (uid) => `/run/netns/ldbox${uid}`;
const inDogNet = (uid, argv) => ["nsenter", `--net=${dogNet(uid)}`, ...argv];
const KEY_HEADER = "x-laterdog-box-key";
const UID_HEADER = "x-laterdog-uid";
const validUid = (uid) => Number.isInteger(uid) && uid >= 30001 && uid <= 39999;
const started = Date.now();
const desktops = new Map();
const refused = { inside: 0, key: 0 };

const KEY = Buffer.from(process.env.LATERDOG_BOX_KEY ?? "");
delete process.env.LATERDOG_BOX_KEY;
if (!/^[0-9a-f]{64}$/.test(KEY.toString())) {
  process.stderr.write("laterdog box: no key was given, so nothing could tell the computers service's calls from a dog's; not serving\n");
  process.exit(2);
}
const keyed = (presented) => typeof presented === "string" && presented.length === KEY.length && timingSafeEqual(Buffer.from(presented), KEY);

const plainAddress = (address) => String(address ?? "").replace(/^::ffff:/, "");
function insideAddresses() {
  const found = new Set(["127.0.0.1", "::1", "0.0.0.0", "::"]);
  for (const list of Object.values(networkInterfaces())) for (const item of list ?? []) found.add(plainAddress(item.address));
  return found;
}
const fromDogNetwork = (plain) => /^10\.201\.\d+\.\d+$/.test(plain);
const fromInside = (address) => { const plain = plainAddress(address); return !plain || plain.startsWith("127.") || fromDogNetwork(plain) || insideAddresses().has(plain); };

const NFT_RULES = `table inet laterdog_box
delete table inet laterdog_box
table inet laterdog_box {
  set browser { typeof tcp dport . meta skuid; }
  chain out {
    type filter hook output priority filter; policy accept;
    oifname "lo" meta skuid != 0 tcp dport ${PORT} drop
    oifname "lo" meta skuid != 0 tcp dport 5900-6199 drop
    oifname "lo" meta skuid != 0 tcp dport 9300-9399 tcp dport . meta skuid != @browser drop
  }
}
table inet laterdog_dognet
delete table inet laterdog_dognet
table inet laterdog_dognet {
  chain post {
    type nat hook postrouting priority srcnat; policy accept;
    ip saddr ${DOG_NETWORK} oifname != "ldh*" masquerade
  }
  chain forward {
    type filter hook forward priority filter; policy accept;
    iifname "ldh*" oifname "ldh*" drop
    oifname "ldh*" ct state established,related accept
    oifname "ldh*" drop
  }
  chain input {
    type filter hook input priority filter; policy accept;
    iifname "ldh*" ct state established,related accept
    iifname "ldh*" drop
  }
}
`;

function guard() {
  const done = { engineSealed: false, hiddenProcesses: [], firewall: false, dogNetworks: false };
  try {
    mkdirSync(ENGINE_ROOT, { recursive: true });
    execFileSync("chown", ["-R", "-h", "0:0", ENGINE_ROOT]);
    execFileSync("chmod", ["-R", "go-w", ENGINE_ROOT]);
    for (const dir of ["/data", "/etc/codex"]) {
      mkdirSync(dir, { recursive: true });
      execFileSync("chown", ["0:0", dir]);
      execFileSync("chmod", ["755", dir]);
    }
    done.engineSealed = true;
  } catch (error) { process.stderr.write(`laterdog box: could not seal the shared engine folder: ${error.message}\n`); }
  for (const line of readFileSync("/proc/self/mounts", "utf8").split("\n")) {
    const [, target, kind] = line.split(" ");
    if (kind !== "proc") continue;
    try { execFileSync("mount", ["-o", "remount,hidepid=invisible", target]); done.hiddenProcesses.push(target); } catch (error) { process.stderr.write(`laterdog box: could not hide other users' processes under ${target}: ${error.message}\n`); }
  }
  try { execFileSync("nft", ["-f", "-"], { input: NFT_RULES }); done.firewall = true; } catch (error) { process.stderr.write(`laterdog box: the per-dog firewall did not load: ${error.message}\n`); }
  try {
    writeFileSync("/proc/sys/net/ipv4/ip_forward", "1");
    execFileSync("ip", ["netns", "list"], { stdio: "ignore" });
    done.dogNetworks = done.firewall;
  } catch (error) { process.stderr.write(`laterdog box: dogs' own networks are not available: ${error.message}\n`); }
  try { mkdirSync(X_AUTH, { recursive: true, mode: 0o700 }); } catch {}
  try {
    mkdirSync("/tmp/.X11-unix", { recursive: true });
    chmodSync("/tmp/.X11-unix", 0o1777);
    mkdirSync(X_SOCKETS, { recursive: true, mode: 0o755 });
    chmodSync("/run/laterdog", 0o711);
    chmodSync(X_SOCKETS, 0o755);
  } catch (error) { process.stderr.write(`laterdog box: the screens' socket folder could not be made: ${error.message}\n`); }
  return done;
}

const guarded = guard();
const packageLists = { readyAt: null, failures: 0 };
function refreshPackageLists() {
  execFile("apt-get", ["-qq", "update"], { timeout: 300_000 }, (error) => {
    if (error) { packageLists.failures += 1; process.stderr.write(`laterdog box: the package lists did not refresh: ${String(error.message).slice(0, 300)}\n`); }
    else packageLists.readyAt = Date.now();
  });
}
refreshPackageLists();
setInterval(refreshPackageLists, 24 * 60 * 60_000).unref();

function browserRule(action, port, uid) {
  try { execFileSync("nft", [action, "element", "inet", "laterdog_box", "browser", `{ ${port} . ${uid} }`], { stdio: "ignore" }); return true; } catch { return false; }
}

function xauthority(display) {
  const cookie = randomBytes(16);
  const field = (value) => { const bytes = Buffer.from(value); const length = Buffer.alloc(2); length.writeUInt16BE(bytes.length); return Buffer.concat([length, bytes]); };
  const entry = (family, address) => { const head = Buffer.alloc(2); head.writeUInt16BE(family); return Buffer.concat([head, field(address), field(String(display)), field("MIT-MAGIC-COOKIE-1"), field(cookie)]); };
  return Buffer.concat([entry(256, hostname()), entry(65535, "")]);
}

const dogDir = (dog) => join(PROFILES, dog);
const dogHome = (dog) => join(dogDir(dog), "home");
const dogEnv = (desktop) => ({ HOME: dogHome(desktop.dog), USER: "dog", LOGNAME: "dog", DISPLAY: `:${desktop.display}`, XAUTHORITY: join(dogHome(desktop.dog), ".Xauthority"), NO_AT_BRIDGE: "1", LANG: "C.UTF-8" });
const asDog = (desktop, command, extra = {}) => [ENTER_DOG, desktop.dog, String(desktop.uid), "env", ...Object.entries({ ...dogEnv(desktop), ...extra }).map(([key, value]) => `${key}=${value}`), ...command];
const rootX = (desktop) => ({ ...process.env, DISPLAY: `:${desktop.display}`, XAUTHORITY: desktop.auth });

function launch(desktop, argv) {
  const child = spawn(argv[0], argv.slice(1), { stdio: "ignore", detached: true, env: { ...process.env, LATERDOG_CWD: dogHome(desktop.dog) } });
  child.on("exit", () => { desktop.exited = (desktop.exited || 0) + 1; });
  desktop.children.push(child);
  return child;
}

const freeSlot = () => {
  const used = new Set([...desktops.values()].map((desktop) => desktop.slot));
  for (let slot = 1; slot <= MAX_DESKTOPS; slot += 1) if (!used.has(slot)) return slot;
  return null;
};

const waitFor = (check, ms = 8000) => new Promise((resolve) => {
  const until = Date.now() + ms;
  const tick = () => execFile(check[0], check.slice(1), (error) => {
    if (!error) resolve(true);
    else if (Date.now() > until) resolve(false);
    else setTimeout(tick, 100);
  });
  tick();
});

async function open(dog, uid) {
  const known = desktops.get(dog);
  if (known) { known.usedAt = Date.now(); return view(dog, known); }
  if (!validUid(uid)) throw new Error("the dog's user was not given");
  const slot = freeSlot();
  if (slot === null) return null;
  const display = 10 + slot;
  const desktop = { dog, uid, slot, display, vncPort: 5900 + display, wsPort: 6100 + slot, debugPort: 9300 + slot, auth: join(X_AUTH, String(display)), children: [], openedAt: Date.now(), usedAt: Date.now(), exited: 0 };
  desktops.set(dog, desktop);
  rmSync(`/tmp/.X${display}-lock`, { force: true });
  rmSync(`/tmp/.X11-unix/X${display}`, { force: true });
  const profile = join(dogDir(dog), "chromium");
  const firstOpen = !existsSync(profile);
  mkdirSync(profile, { recursive: true });
  chownSync(profile, uid, uid);
  if (firstOpen) await giveSharedLogins(dog, uid, profile);
  const cookie = xauthority(display);
  writeFileSync(desktop.auth, cookie, { mode: 0o600 });
  const own = join(dogHome(dog), ".Xauthority");
  writeFileSync(own, cookie, { mode: 0o600 });
  chownSync(own, uid, uid);
  for (const lock of ["SingletonLock", "SingletonSocket", "SingletonCookie"]) rmSync(join(profile, lock), { force: true });
  launch(desktop, ["Xvfb", `:${display}`, "-screen", "0", `${GEOMETRY}x24`, "-nolisten", "tcp", "-auth", desktop.auth, "-s", "0", "-dpms"]);
  const up = await waitFor(["env", `XAUTHORITY=${desktop.auth}`, "xdpyinfo", "-display", `:${display}`]);
  if (!up) { await close(dog); throw new Error("display did not start"); }
  browserRule("add", desktop.debugPort, uid);
  launch(desktop, ["x11vnc", "-display", `:${display}`, "-auth", desktop.auth, "-forever", "-shared", "-nopw", "-localhost", "-rfbport", String(desktop.vncPort), "-xkb", "-noxdamage", "-quiet"]);
  launch(desktop, ["laterdog-websockify", `0.0.0.0:${desktop.wsPort}`, `localhost:${desktop.vncPort}`]);
  launch(desktop, asDog(desktop, ["xfwm4"]));
  launch(desktop, asDog(desktop, ["chromium", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--password-store=basic", "--disable-dev-shm-usage", "--hide-crash-restore-bubble", "--start-maximized", `--remote-debugging-port=${desktop.debugPort}`, "--remote-debugging-address=127.0.0.1"]));
  await waitFor(inDogNet(uid, ["curl", "-sf", "-o", "/dev/null", `http://127.0.0.1:${desktop.debugPort}/json/version`]), 20_000);
  return view(dog, desktop);
}

const exited = (child, ms) => new Promise((resolve) => {
  if (child.exitCode !== null || child.signalCode !== null) return resolve(true);
  const timer = setTimeout(() => resolve(false), ms);
  child.once("exit", () => { clearTimeout(timer); resolve(true); });
});

const QUIT_BROWSER = `const port = process.argv[1];
const version = await (await fetch("http://127.0.0.1:" + port + "/json/version", { signal: AbortSignal.timeout(3000) })).json();
const socket = new WebSocket(version.webSocketDebuggerUrl);
await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; setTimeout(reject, 3000); });
socket.send(JSON.stringify({ id: 1, method: "Browser.close" }));
await new Promise((resolve) => setTimeout(resolve, 200));
process.exit(0);`;

const quitBrowser = (desktop) => new Promise((resolve) => {
  const argv = inDogNet(desktop.uid, [process.execPath, "--input-type=module", "-e", QUIT_BROWSER, String(desktop.debugPort)]);
  execFile(argv[0], argv.slice(1), { timeout: 8000 }, (error) => resolve(!error));
});

function browserMains(profile) {
  const pids = [];
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    let args;
    try { args = readFileSync(`/proc/${entry}/cmdline`, "utf8").split("\0"); } catch { continue; }
    if (args.includes(`--user-data-dir=${profile}`) && !args.some((arg) => arg.startsWith("--type="))) pids.push(Number(entry));
  }
  return pids;
}

const browserGone = (profile, ms) => new Promise((resolve) => {
  const until = Date.now() + ms;
  const tick = () => execFile("pgrep", ["-f", "--", `--user-data-dir=${profile}`], (error) => {
    if (error) resolve(true);
    else if (Date.now() > until) resolve(false);
    else setTimeout(tick, 200);
  });
  tick();
});

async function close(dog) {
  const desktop = desktops.get(dog);
  if (!desktop) return false;
  desktops.delete(dog);
  const profile = join(PROFILES, dog, "chromium");
  const quit = await quitBrowser(desktop);
  if (!quit || !(await browserGone(profile, 20_000))) for (const pid of browserMains(profile)) { try { process.kill(pid, "SIGTERM"); } catch {} }
  if (!(await browserGone(profile, 20_000))) await run("pkill", ["-KILL", "-f", "--", `--user-data-dir=${profile}`]);
  for (const child of [...desktop.children].reverse()) {
    try { process.kill(-child.pid, "SIGTERM"); } catch {}
    if (!(await exited(child, 10_000))) { try { process.kill(-child.pid, "SIGKILL"); } catch {} }
  }
  browserRule("delete", desktop.debugPort, desktop.uid);
  rmSync(desktop.auth, { force: true });
  return true;
}

const view = (dog, desktop) => ({ dog, display: desktop.display, viewerPort: desktop.wsPort, openedAt: desktop.openedAt, idleMs: Date.now() - desktop.usedAt, restarts: desktop.exited });

function memory() {
  try {
    const info = Object.fromEntries(readFileSync("/proc/meminfo", "utf8").split("\n").filter(Boolean).map((line) => { const [key, value] = line.split(":"); return [key, Number.parseInt(value, 10) * 1024]; }));
    return { totalBytes: info.MemTotal, availableBytes: info.MemAvailable };
  } catch { return null; }
}

const screenshot = (desktop) => new Promise((resolve) => {
  const file = join(tmpdir(), `box-${desktop.display}-${Date.now()}.png`);
  execFile("scrot", ["-o", file], { env: rootX(desktop), timeout: 10_000 }, (error) => {
    if (error) return resolve(null);
    try { resolve(readFileSync(file)); } catch { resolve(null); } finally { rmSync(file, { force: true }); }
  });
});

setInterval(() => {
  for (const [dog, desktop] of desktops) if (Date.now() - desktop.usedAt > IDLE_MS) void close(dog);
}, 60_000).unref();

const readBody = (req) => new Promise((resolve) => {
  let text = "";
  req.on("data", (chunk) => { text += chunk; if (text.length > 70_000) req.destroy(); });
  req.on("end", () => { try { resolve(JSON.parse(text || "{}")); } catch { resolve(null); } });
});

function xdotool(desktop, args) {
  return new Promise((resolve) => execFile("xdotool", args, { env: rootX(desktop), timeout: 15_000 }, (error) => resolve(!error)));
}

async function input(desktop, body) {
  if (!body || typeof body.action !== "string") return false;
  if (body.action === "click" && Number.isInteger(body.x) && Number.isInteger(body.y)) return xdotool(desktop, ["mousemove", "--sync", String(body.x), String(body.y), "click", "1"]);
  if (body.action === "type" && typeof body.text === "string" && body.text.length <= 4000) return xdotool(desktop, ["type", "--delay", "20", "--", body.text]);
  if (body.action === "key" && typeof body.keys === "string" && /^[\w+ -]{1,100}$/.test(body.keys)) return xdotool(desktop, ["key", "--", ...body.keys.split(" ")]);
  if (body.action === "open" && typeof body.url === "string" && /^https?:\/\/\S{1,2000}$/.test(body.url)) {
    await xdotool(desktop, ["search", "--sync", "--onlyvisible", "--class", "chromium", "windowactivate", "--sync"]);
    return (await xdotool(desktop, ["key", "ctrl+l"])) && (await xdotool(desktop, ["type", "--delay", "10", "--", body.url])) && xdotool(desktop, ["key", "Return"]);
  }
  return false;
}

const PACK_EXCLUDES = ["--exclude=home/.cache/laterdog-apt", "--exclude=home/.cache/laterdog-apt.lock", "--exclude=Cache", "--exclude=Code Cache", "--exclude=GPUCache", "--exclude=GrShaderCache", "--exclude=ShaderCache", "--exclude=Singleton*", "--exclude=*.tmp", "--exclude=.Xauthority"];

const run = (command, args) => new Promise((resolve) => execFile(command, args, { timeout: 300_000, maxBuffer: 1024 * 1024 }, (error) => resolve(!error)));
const fileSha256 = async (file) => { const hash = createHash("sha256"); await pipeline(createReadStream(file), hash); return hash.digest("hex"); };

async function pack(dog) {
  if (!existsSync(join(PROFILES, dog))) return null;
  const file = join(tmpdir(), `box-pack-${dog}-${Date.now()}.tgz`);
  if (!(await run("tar", ["-czf", file, ...PACK_EXCLUDES, "-C", PROFILES, dog]))) { rmSync(file, { force: true }); return null; }
  return { file, bytes: statSync(file).size, sha256: await fileSha256(file) };
}

async function unpack(dog, uid, req, expected) {
  const file = join(tmpdir(), `box-unpack-${dog}-${Date.now()}.tgz`);
  try {
    await pipeline(req, createWriteStream(file));
    if (await fileSha256(file) !== expected) return "checksum";
    const staging = join(PROFILES, `.incoming-${dog}`);
    rmSync(staging, { recursive: true, force: true });
    mkdirSync(staging, { recursive: true });
    if (!(await run("tar", ["-xzf", file, "-C", staging]))) return "unreadable";
    if (!existsSync(join(staging, dog))) return "unreadable";
    rmSync(join(PROFILES, dog), { recursive: true, force: true });
    await run("mv", [join(staging, dog), join(PROFILES, dog)]);
    rmSync(staging, { recursive: true, force: true });
    await run("chown", ["-R", "-h", `${uid}:${uid}`, join(PROFILES, dog)]);
    await run("chmod", ["700", join(PROFILES, dog)]);
    return "ok";
  } finally { rmSync(file, { force: true }); }
}

async function giveSharedLogins(dog, uid, profile) {
  for (const [site, from] of Object.entries(sharedLogins())) {
    if (from === dog || !DOG.test(from)) continue;
    const source = join(dogDir(from), "chromium");
    if (existsSync(source)) await copyCookies(source, site, [{ profile, uid }]);
  }
}

async function shareLogin(from, site) {
  if (!DOG.test(from)) return { status: 400, body: { error: { code: "bad_dog", message: "Name the dog that is signed in." } } };
  const badSite = checkSite(site);
  if (badSite) return { status: 400, body: { error: { code: "bad_site", message: badSite } } };
  const source = join(dogDir(from), "chromium");
  if (!existsSync(source)) return { status: 404, body: { error: { code: "no_profile", message: "This dog has no browser on the box yet." } } };
  const targets = [];
  for (const dog of readdirSync(PROFILES)) {
    if (dog === from || !DOG.test(dog)) continue;
    const uid = statSync(dogDir(dog)).uid;
    if (!validUid(uid)) continue;
    if (desktops.has(dog)) await close(dog);
    targets.push({ profile: join(dogDir(dog), "chromium"), uid });
  }
  for (const target of targets) { mkdirSync(target.profile, { recursive: true }); chownSync(target.profile, target.uid, target.uid); }
  const copied = await copyCookies(source, site, targets);
  if (!copied.ok) return { status: copied.error === "not_signed_in" || copied.error === "no_cookies" ? 409 : 502, body: { error: { code: copied.error, message: copied.error === "not_signed_in" || copied.error === "no_cookies" ? `This dog's browser has no saved sign-in for ${site}. Sign in on its desktop first.` : `The sign-in could not be copied (${copied.error}).` } } };
  rememberLogin(site, from);
  return { status: 200, body: { site, from, cookies: copied.cookies, dogs: Object.keys(copied.copied ?? {}).length } };
}

function profiles() {
  if (!existsSync(PROFILES)) return [];
  return readdirSync(PROFILES).filter((name) => DOG.test(name)).map((dog) => ({ dog, open: desktops.has(dog), changedAt: statSync(join(PROFILES, dog)).mtimeMs }));
}

const RUN_OUTPUT_CAP = 8 * 1024 * 1024;

function runOnDesktop(desktop, command, timeoutMs) {
  return new Promise((resolve) => {
    const argv = asDog(desktop, ["bash", "-c", command], { LATERDOG_PAGE_CDP_PORT: String(desktop.debugPort) });
    const child = spawn(argv[0], argv.slice(1), { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, LATERDOG_CWD: dogHome(desktop.dog) } });
    let stdout = "";
    let stderr = "";
    let done = false;
    child.stdout.on("data", (chunk) => { if (stdout.length < RUN_OUTPUT_CAP) stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-4000); });
    const finish = (exitCode) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.stdout.destroy();
      child.stderr.destroy();
      resolve({ ok: exitCode === 0, exitCode, stdout, stderr });
    };
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} finish(null); }, timeoutMs);
    child.on("exit", (code) => setTimeout(() => finish(code), 50));
    child.on("error", () => finish(null));
  });
}

const send = (res, status, body) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };

const server = createServer(async (req, res) => {
  if (!keyed(req.headers[KEY_HEADER])) {
    refused.key += 1;
    process.stderr.write(`laterdog box: refused ${req.method} ${req.url} without the computers service's key (from ${req.socket.remoteAddress}, ${refused.key} so far)\n`);
    return send(res, 401, { error: { code: "unauthorized", message: "Only the computers service may call the box." } });
  }
  const url = new URL(req.url, "http://box");
  const match = /^\/desktops\/([^/]+)(\/screenshot|\/touch|\/input|\/run)?$/.exec(url.pathname);
  try {
    const profile = /^\/profiles\/([^/]+)$/.exec(url.pathname);
    if (url.pathname === "/profiles" && req.method === "GET") return send(res, 200, { profiles: profiles() });
    if (profile && DOG.test(profile[1])) {
      const dog = profile[1];
      if (req.method === "GET") {
        const packed = await pack(dog);
        if (!packed) return send(res, 404, { error: { code: "no_profile", message: "This dog has no profile on the box." } });
        res.writeHead(200, { "content-type": "application/gzip", "content-length": String(packed.bytes), "x-laterdog-sha256": packed.sha256 });
        await pipeline(createReadStream(packed.file), res).finally(() => rmSync(packed.file, { force: true }));
        return;
      }
      if (req.method === "PUT") {
        if (desktops.has(dog)) return send(res, 409, { error: { code: "desktop_open", message: "Close the dog's desktop before restoring its profile." } });
        const expected = String(req.headers["x-laterdog-sha256"] ?? "");
        if (!/^[0-9a-f]{64}$/.test(expected)) return send(res, 400, { error: { code: "no_checksum", message: "Send the package's sha256." } });
        const uid = Number(req.headers[UID_HEADER]);
        if (!validUid(uid)) return send(res, 400, { error: { code: "no_user", message: "Send the dog's user." } });
        const outcome = await unpack(dog, uid, req, expected);
        return outcome === "ok" ? send(res, 200, { restored: dog }) : send(res, 422, { error: { code: outcome, message: `The profile package was refused (${outcome}).` } });
      }
    }
    if (url.pathname === "/shared/tools" && req.method === "GET") return send(res, 200, { installed: installedTools(), bin: SHARED_BIN });
    if (url.pathname === "/shared/tools" && req.method === "POST") {
      const body = await readBody(req);
      const done = await installShared(body?.manager, body?.packages);
      return done.ok ? send(res, 200, done) : send(res, done.status ?? 502, { error: { code: "shared_install", message: done.error } });
    }
    if (url.pathname === "/shared/logins" && req.method === "GET") return send(res, 200, { logins: sharedLogins() });
    if (url.pathname === "/shared/logins" && req.method === "POST") {
      const body = await readBody(req);
      const shared = await shareLogin(body?.from, body?.site);
      return send(res, shared.status, shared.body);
    }
    if (url.pathname === "/shared/logins" && req.method === "PUT") {
      const body = await readBody(req);
      for (const [site, from] of Object.entries(body?.logins ?? {})) if (!checkSite(site) && DOG.test(String(from))) rememberLogin(site, String(from));
      return send(res, 200, { logins: sharedLogins() });
    }
    if (url.pathname === "/status" && req.method === "GET") {
      return send(res, 200, { box: { uptimeMs: Date.now() - started, maxDesktops: MAX_DESKTOPS, idleMs: IDLE_MS, memory: memory(), guard: { keyed: true, ...guarded, packageListsAt: packageLists.readyAt, refusedInside: refused.inside, refusedKey: refused.key } }, desktops: [...desktops].map(([dog, desktop]) => view(dog, desktop)) });
    }
    if (!match || !DOG.test(match[1])) return send(res, 404, { error: { code: "not_found", message: "No such box route." } });
    const dog = match[1];
    if (!match[2] && req.method === "POST") {
      const asked = await readBody(req);
      const opened = await open(dog, asked?.uid);
      return opened ? send(res, 200, { desktop: opened }) : send(res, 429, { error: { code: "box_full", message: `The box already shows ${MAX_DESKTOPS} desktops.` } });
    }
    if (!match[2] && req.method === "DELETE") return send(res, 200, { closed: await close(dog) });
    const desktop = desktops.get(dog);
    if (!desktop) return send(res, 404, { error: { code: "no_desktop", message: "This dog has no desktop open." } });
    desktop.usedAt = Date.now();
    if (match[2] === "/touch" && req.method === "POST") return send(res, 200, { desktop: view(dog, desktop) });
    if (match[2] === "/run" && req.method === "POST") {
      const body = await readBody(req);
      if (!body || typeof body.command !== "string" || !body.command || body.command.length > 64_000) return send(res, 400, { error: { code: "bad_command", message: "Send a command." } });
      const timeoutMs = Math.min(Math.max(Number(body.timeoutMs) || 60_000, 1000), 300_000);
      return send(res, 200, await runOnDesktop(desktop, body.command, timeoutMs));
    }
    if (match[2] === "/input" && req.method === "POST") {
      const done = await input(desktop, await readBody(req));
      return done ? send(res, 200, { done: true }) : send(res, 400, { error: { code: "bad_input", message: "Send click with x and y, type with text, key with keys, or open with an http(s) url." } });
    }
    if (match[2] === "/screenshot" && req.method === "GET") {
      const png = await screenshot(desktop);
      if (!png) return send(res, 503, { error: { code: "no_screenshot", message: "The desktop could not be captured." } });
      res.writeHead(200, { "content-type": "image/png" });
      return res.end(png);
    }
    return send(res, 405, { error: { code: "method", message: "Method not allowed." } });
  } catch (error) {
    return send(res, 500, { error: { code: "box_error", message: error instanceof Error ? error.message : String(error) } });
  }
});
server.on("connection", (socket) => {
  if (!fromInside(socket.remoteAddress)) return;
  refused.inside += 1;
  process.stderr.write(`laterdog box: refused a connection from inside this machine (${socket.remoteAddress}, ${refused.inside} so far)\n`);
  socket.destroy();
});
server.listen(PORT, "0.0.0.0");

process.on("SIGTERM", async () => { await Promise.all([...desktops.keys()].map((dog) => close(dog))); process.exit(0); });
