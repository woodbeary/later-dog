import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { cloudFolderRefusal, cloudTargets, cloudWalkRefusal } from "./cloud-only-walks.mjs";

const HOME = "/Users/pat";

const MAC = {
  "/Users/pat": "dir",
  "/Users/pat/Documents": "dir",
  "/Users/pat/Documents/Archive": "dir",
  "/Users/pat/Documents/Archive/Paris.fcpbundle": "cloud-dir",
  "/Users/pat/Documents/Archive/notes.pdf": "cloud-file",
  "/Users/pat/Documents/Local": "dir",
  "/Users/pat/Documents/Local/a.txt": "file",
  "/Users/pat/Desktop": "dir",
  "/Users/pat/Library": "dir",
  "/Users/pat/Library/Mobile Documents": "dir",
  "/Users/pat/Library/CloudStorage": "dir",
  "/Users/pat/code/app": "dir",
};

const depthOf = file => file.split("/").filter(Boolean).length;

function fakeMac(entries = MAC, { slow = false } = {}) {
  const calls = [];
  const run = async (file, args) => {
    calls.push([file, ...args]);
    if (file === "/usr/bin/stat") {
      const kind = entries[args.at(-1)];
      if (!kind) return { stdout: "", failed: true, timedOut: false };
      return { stdout: `${kind.startsWith("cloud") ? "40000060" : "0"} ${kind.endsWith("dir") ? "Directory" : "Regular File"}\n`, failed: false, timedOut: false };
    }
    if (slow) return { stdout: "", failed: true, timedOut: true };
    const target = args[1];
    const at = args.indexOf("-maxdepth");
    const limit = at < 0 ? Infinity : Number(args[at + 1]);
    const dirsOnly = args.includes("-type");
    const hit = Object.entries(entries).find(([file, kind]) => kind.startsWith("cloud")
      && (file === target || file.startsWith(`${target}/`))
      && depthOf(file) - depthOf(target) <= limit
      && (!dirsOnly || kind.endsWith("dir")));
    return { stdout: hit ? `${hit[0]}\n` : "", failed: false, timedOut: false };
  };
  return { run, calls };
}

const judge = (command, { cwd = HOME, mac = fakeMac(), platform = "darwin" } = {}) =>
  cloudWalkRefusal(command, { cwd, home: HOME, platform, run: mac.run });

test("walks that would reach files only in iCloud are refused and name what would download", async () => {
  const refused = [
    "du -sh ~/*",
    "du -sh ~/Documents",
    "find ~ -name '*.pdf'",
    "find . -name x",
    "cd ~ && du -sh *",
    "grep -r lease ~/Documents",
    "grep -rn --include='*.txt' lease ~/Documents/Archive",
    "rg lease ~/Documents/Archive",
    "ls -R ~/Documents",
    "ls -la ~/Documents/Archive/Paris.fcpbundle",
    "tree ~/Documents",
    "for d in ~/*; do du -sh \"$d\"; done",
    "ls ~ | xargs -I{} du -sh ~/{}",
    "ls ~/Documents | while read -r name; do du -sh \"$name\"; done",
    "bash -c 'du -sh ~/Documents'",
    "zsh -lc \"find $HOME -type f\"",
    "sudo -u pat du -sh /Users/pat/Documents",
    "nice -n 10 timeout 60 du -sh ~/Documents",
    "python3 -c \"import os; [print(r) for r, d, f in os.walk(os.path.expanduser('~'))]\"",
    "python3 - <<'EOF'\nimport os\nfor root, dirs, files in os.walk('/Users/pat/Documents'):\n    print(root)\nEOF",
    "node -e \"require('fs').readdirSync(require('os').homedir(), { recursive: true })\"",
    "tar czf /tmp/docs.tgz ~/Documents",
    "cp -R ~/Documents/Archive /tmp/archive",
    "D=~/Documents; du -sh \"$D\"",
    "export D=$HOME/Documents && find \"$D\" -type f",
    "find /System/Volumes/Data/Users/pat/Documents -name x",
    "fd pdf ~/Documents",
    "du -sh ~/Documents/{Archive,Local}",
    "echo start; du -sh \"$(echo ~)/Documents\"",
    "cd ~/Documents/Archive\nrg lease",
    "find ~ -maxdepth 4 -name '*.pdf'",
  ];
  for (const command of refused) {
    const refusal = await judge(command);
    assert.match(refusal ?? "", /only in iCloud or another cloud drive/, command);
    assert.match(refusal, /(Paris\.fcpbundle|notes\.pdf)/, command);
    assert.match(refusal, /mdfind -onlyin/, command);
  }
});

test("listing a folder, local walks, reading files and searching with Spotlight still run", async () => {
  const allowed = [
    "ls ~",
    "ls -la ~/Documents",
    "ls ~/Documents/Archive",
    "du -sh ~/code/app",
    "find ~/Documents/Local -name a.txt",
    "cat ~/Documents/Archive/notes.pdf",
    "du -sh ~/Documents/Archive/notes.pdf",
    "grep lease ~/Documents/Archive/notes.pdf",
    "mdfind -onlyin ~/Documents lease",
    "find ~ -maxdepth 1 -name x",
    "find ~ -maxdepth 2 -name '*.dmg'",
    "find ~ -maxdepth 3 -name '*.pdf'",
    "echo 'find ~ -name x' > notes.txt",
    "cat > walk.md <<'EOF'\ndu -sh ~/Documents\nEOF",
    "git -C ~/code/app status",
    "cat list.txt | rg foo",
    "df -h",
    "python3 -c 'print(1 + 2)'",
  ];
  for (const command of allowed) assert.equal(await judge(command), null, command);
  assert.equal(await judge("rg TODO", { cwd: "/Users/pat/code/app" }), null);
});

test("commands that never come near the cloud folders cost no checks", async () => {
  const mac = fakeMac();
  for (const command of ["du -sh ~/code/app", "rg TODO src", "ls ~", "pnpm test", "find /tmp -name x"]) await judge(command, { cwd: "/Users/pat/code/app", mac });
  assert.deepEqual(mac.calls, []);
});

test("only a Mac has iCloud folders to protect", async () => {
  assert.equal(await judge("du -sh ~/Documents", { platform: "linux" }), null);
});

test("a check that runs out of time refuses and says why", async () => {
  const refusal = await judge("find ~/Documents -name x", { mac: fakeMac(MAC, { slow: true }) });
  assert.match(refusal ?? "", /couldn't check in time/);
});

test("search_files and list_files are refused only where files are only in the cloud", async () => {
  const { run } = fakeMac();
  const search = target => cloudFolderRefusal(target, { verb: "This search", home: HOME, platform: "darwin", run });
  const list = target => cloudFolderRefusal(target, { verb: "Listing this folder", depth: 1, kind: "lists", home: HOME, platform: "darwin", run });
  assert.match(await search("/Users/pat/Documents") ?? "", /^This search would go through ~\/Documents\/Archive\/(Paris\.fcpbundle|notes\.pdf)/);
  assert.match(await search("/Users/pat") ?? "", /^This search would go through ~\/Documents\/Archive/);
  assert.equal(await search("/Users/pat/Documents/Local"), null);
  assert.equal(await search("/Users/pat/code/app"), null);
  assert.match(await list("/Users/pat/Documents/Archive/Paris.fcpbundle") ?? "", /^Listing this folder would go through ~\/Documents\/Archive\/Paris\.fcpbundle/);
  assert.equal(await list("/Users/pat/Documents/Archive"), null);
  assert.equal(await list("/Users/pat/Documents"), null);
});

test("cloud targets follow globs, depth limits and folders above the cloud folders", () => {
  const paths = (pattern, depth) => cloudTargets(pattern, depth, HOME).map(target => `${target.path}:${target.depth}`);
  assert.deepEqual(paths("/Users/pat", Infinity), ["/Users/pat/Documents:Infinity", "/Users/pat/Desktop:Infinity", "/Users/pat/Library/Mobile Documents:Infinity", "/Users/pat/Library/CloudStorage:Infinity"]);
  assert.deepEqual(paths("/Users/pat/D*", Infinity), ["/Users/pat/Documents:Infinity", "/Users/pat/Desktop:Infinity"]);
  assert.deepEqual(paths("/Users/pat", 2), ["/Users/pat/Documents:1", "/Users/pat/Desktop:1"]);
  assert.deepEqual(paths("/Users/pat/Documents/Archive/*", 1), ["/Users/pat/Documents/Archive:2"]);
  assert.deepEqual(paths("/Users/pat/code", Infinity), []);
  assert.deepEqual(paths("/", Infinity).length, 4);
});

test("sourced setup files are not judged, and script files count only for the folders they name", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "laterdog-cloud-walks-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const write = async (name, text) => { const file = path.join(dir, name); await writeFile(file, text); return file; };
  const library = await write("library.sh", "helper() { find \"$1\" -type f | xargs du -sh; }\necho \"$HOME\"\n");
  const walker = await write("walk.sh", "du -sh /Users/pat/Documents\n");
  const named = await write("named.py", "import os\nfor root, dirs, files in os.walk('/Users/pat/Documents'):\n    print(root)\n");
  const quiet = await write("quiet.py", "import os\nprint(os.path.expanduser('~'))\nfor root, dirs, files in os.walk('build'):\n    print(root)\n");
  assert.equal(await judge(`source ${library} && helper ~/code/app`), null);
  assert.equal(await judge(`bash ${library}`), null);
  assert.equal(await judge(`python3 ${quiet}`, { cwd: "/Users/pat/code/app" }), null);
  assert.match(await judge(`bash ${walker}`) ?? "", /only in iCloud/);
  assert.match(await judge(`python3 ${named}`) ?? "", /^This python3 code would go through ~\/Documents\/Archive/);
});
