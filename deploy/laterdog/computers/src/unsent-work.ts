import { FIRST_DOG_UID } from "./box-machine";

export const KEEP_UNSENT_TIMEOUT_MS = 180_000;
export const UNSENT_LIMIT_BYTES = 2 * 1024 ** 3;
export const UNSENT_ROOM_TO_SPARE_BYTES = 256 * 1024 ** 2;
export const UNSENT_FOLDER = "unsent-work";
export const PARTLY_PACKED_EXIT = 3;

export const KEEP_UNSENT_PROGRAM = `
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawnSync } = require("node:child_process");

const state = process.env.KEEP_STATE;
const home = fs.realpathSync(process.env.KEEP_HOME);
const limit = Number(process.env.KEEP_LIMIT);
const spare = Number(process.env.KEEP_SPARE);
const generation = process.env.KEEP_GENERATION;

const slash = Buffer.from("/");
const reinstallable = Buffer.from("node_modules");
const read = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
};
const inside = (child, parent) => child === parent || child.startsWith(parent + path.sep);
const digest = (file) => {
  const hash = crypto.createHash("sha256");
  const chunk = Buffer.alloc(1 << 20);
  const open = fs.openSync(file, "r");
  try {
    for (let n; (n = fs.readSync(open, chunk, 0, chunk.length, null)) > 0; ) hash.update(chunk.subarray(0, n));
  } finally {
    fs.closeSync(open);
  }
  return hash.digest("hex");
};
const stampOf = (s) => [s.dev, s.ino, s.size, s.mode, s.mtimeNs, s.ctimeNs].join(":");

const folders = [];
const missed = [];
const miss = (what, error) => missed.push(what + " (" + (error.code || error.message) + ")");
const records = fs.existsSync(state) ? fs.readdirSync(state).filter((name) => /^[a-f0-9]{64}$/.test(name)).sort() : [];

for (const record of records) {
  let folder;
  try {
    const grant = read(path.join(state, record, "grant.json"));
    if (!grant || !grant.path || !fs.existsSync(grant.path)) continue;
    folder = fs.realpathSync(grant.path);
  } catch (error) {
    miss("the record of a linked folder " + record.slice(0, 8), error);
    continue;
  }
  if (inside(folder, home)) continue;
  let sent = new Map();
  try {
    const checked = read(path.join(state, record, "checked.json"));
    sent = new Map(((checked && checked.files) || []).map((file) => [file.entry.path, file]));
  } catch {}
  const root = Buffer.from(folder);
  const found = [];
  const walk = (at) => {
    let items;
    try {
      items = fs.readdirSync(at ? Buffer.concat([root, slash, at]) : root, { withFileTypes: true, encoding: "buffer" });
    } catch (error) {
      miss(path.join(folder, String(at || "")), error);
      return;
    }
    for (const item of items) {
      const relative = at ? Buffer.concat([at, slash, item.name]) : item.name;
      const full = Buffer.concat([root, slash, relative]);
      try {
        if (item.isDirectory()) {
          if (!item.name.equals(reinstallable)) walk(relative);
          continue;
        }
        const was = sent.get(relative.toString("utf8"));
        if (item.isSymbolicLink()) {
          if (!was || was.entry.kind !== "link" || was.entry.target !== fs.readlinkSync(full)) found.push({ relative, size: 0 });
          continue;
        }
        if (!item.isFile()) continue;
        const now = fs.statSync(full, { bigint: true });
        const size = Number(now.size);
        if (was && was.entry.kind === "file" && was.entry.size === size && (was.stamp === stampOf(now) || digest(full) === was.entry.sha256)) continue;
        fs.accessSync(full, fs.constants.R_OK);
        found.push({ relative, size });
      } catch (error) {
        miss(path.join(folder, String(relative)), error);
      }
    }
  };
  walk(null);
  if (found.length) folders.push({ folder, found, packed: [], left: [] });
}

const out = path.join(home, process.env.KEEP_FOLDER);
if (folders.length) {
  fs.mkdirSync(out, { recursive: true });
  const disk = fs.statfsSync(home);
  let room = Math.min(limit, disk.bavail * disk.bsize - spare);
  const all = folders.flatMap((plan) => plan.found.map((file) => ({ plan, file })));
  all.sort((one, other) => one.file.size - other.file.size);
  for (const { plan, file } of all) {
    if (file.size > room) plan.left.push(file);
    else {
      room -= file.size;
      plan.packed.push(file);
    }
  }
}

for (const plan of folders) {
  const holds = crypto.createHash("sha256").update(plan.folder);
  for (const file of plan.packed) holds.update("\\0").update(file.relative);
  const label = "gen" + generation + "-" + path.basename(plan.folder) + "-" + holds.digest("hex").slice(0, 8);
  const archive = path.join(out, label + ".tar.gz");
  const lines = [];
  if (plan.packed.length) {
    const partial = archive + ".partial";
    const names = Buffer.concat(plan.packed.flatMap((file) => [file.relative, Buffer.from([0])]));
    const tar = spawnSync("tar", ["-czf", partial, "-C", plan.folder, "--no-recursion", "--null", "-T", "-"], { input: names, maxBuffer: 1 << 20 });
    if (tar.status !== 0 && tar.status !== 1) {
      fs.rmSync(partial, { force: true });
      missed.push(plan.folder + " (tar stopped with " + tar.status + ": " + String(tar.stderr || tar.error).slice(-200) + ")");
      continue;
    }
    fs.renameSync(partial, archive);
    lines.push("These " + plan.packed.length + " files from " + plan.folder + " had not been saved to the shared folder when this computer restarted.", "Unpack them into an empty folder with: tar -xzf " + label + ".tar.gz");
    console.log("packed " + plan.packed.length + " files from " + plan.folder);
  }
  if (plan.left.length) {
    missed.push(plan.left.length + " files of " + plan.folder + " (too large to keep)");
    lines.push("", plan.left.length + " larger files from " + plan.folder + " did not fit and are not in any archive:", ...plan.left.slice(0, 200).map((file) => String(file.relative)));
  }
  fs.writeFileSync(path.join(out, label + ".txt"), lines.join("\\n") + "\\n");
}

if (missed.length) {
  console.error("not packed: " + missed.slice(0, 5).join("; ") + (missed.length > 5 ? "; and " + (missed.length - 5) + " more" : ""));
  process.exitCode = ${PARTLY_PACKED_EXIT};
}
`;

export function keepUnsentCommand(generation: number, { limit = UNSENT_LIMIT_BYTES, spare = UNSENT_ROOM_TO_SPARE_BYTES, state = "/home/dog/.laterdog-engine/work-folders" } = {}): string {
  const env = `PATH="/usr/local/bin:/usr/bin:/bin:$PATH" KEEP_STATE='${state}' KEEP_HOME="$HOME" KEEP_FOLDER='${UNSENT_FOLDER}' KEEP_GENERATION=${Math.trunc(generation)} KEEP_LIMIT=${limit} KEEP_SPARE=${spare}`;
  return `${env} node - <<'LATERDOG_KEEP'\n${KEEP_UNSENT_PROGRAM}\nLATERDOG_KEEP`;
}

export function mayKeepUnsent(uid: number): boolean {
  return Number.isSafeInteger(uid) && uid >= FIRST_DOG_UID;
}
