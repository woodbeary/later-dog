import { execFile, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CLICK_TARGET_SCRIPT } from "./click-target-script.ts";

interface PlaceClean {
  DOG_SCRATCH: readonly string[];
  leftoversScript(dog: string, uid: number, paths: { places: string; scratch: string[]; owner: number }): string;
  readLeftovers(out: string): { found: Array<{ kind: string; path: string }>; count: number } | undefined;
}

const run = promisify(execFile);
const python = (spawnSync("python3", ["-c", "import sys; print(sys.executable)"], { encoding: "utf8" }).stdout ?? "").trim();
const computers = fileURLToPath(new URL("../../deploy/laterdog/computers/", import.meta.url));

const PICTURES = String.raw`
import importlib.util, json, os, sys

spec = importlib.util.spec_from_file_location("click", sys.argv[1])
click = importlib.util.module_from_spec(spec)
spec.loader.exec_module(click)

click.FOLDER = json.loads(sys.argv[2])[click.FOLDER]
click.KEEP_GAP = 0
click.x_screen = lambda: ((64, 32, 256), lambda: bytes(64 * 32 * 4))

def verdict(picture):
    return click.check(picture, 10, 10)["verdict"]

for display in (":1", ":2", ":7"):
    os.environ["DISPLAY"] = display
    click.keep("aa")
    click.keep("bb")
said = {"newest": verdict("bb"), "replaced": verdict("aa")}
os.environ["DISPLAY"] = ":1"
said["another display"] = verdict("bb")
print(json.dumps(said), flush=True)

class CutOff:
    def __init__(self, out):
        self.out = out
    def __enter__(self):
        return self
    def __exit__(self, *_):
        self.out.close()
    def write(self, data):
        if len(data) < 1000:
            return self.out.write(data)
        self.out.write(data[:len(data) // 2])
        self.out.flush()
        os._exit(0)

opened = os.fdopen
os.fdopen = lambda descriptor, mode: CutOff(opened(descriptor, mode))
click.keep("cc")
`;

const AFTER = String.raw`
import importlib.util, json, os, sys

spec = importlib.util.spec_from_file_location("click", sys.argv[1])
click = importlib.util.module_from_spec(spec)
spec.loader.exec_module(click)

click.FOLDER = json.loads(sys.argv[2])[click.FOLDER]
click.x_screen = lambda: ((64, 32, 256), lambda: bytes(64 * 32 * 4))
os.environ["DISPLAY"] = ":1"
print(click.check("cc", 10, 10)["verdict"])
`;

describe.skipIf(!python)("what the click watch leaves on a shared computer", { timeout: 60_000 }, () => {
  const DOG = "rex";
  const UID = 30001;
  let clean: PlaceClean;
  let root: string;
  let places: string;
  let mounts: Record<string, string>;

  beforeAll(async () => {
    clean = await import(join(computers, "src/box-place-clean.ts")) as PlaceClean;
    root = realpathSync(mkdtempSync(join(tmpdir(), "click-target-left-")));
    places = join(root, "places");
    mounts = Object.fromEntries([
      ["/tmp", join(places, DOG, "tmp")],
      ...clean.DOG_SCRATCH.map((folder) => [folder, join(root, folder.slice(1).replaceAll("/", "-"))]),
    ]);
    mkdirSync(join(places, DOG, "data"), { recursive: true });
    for (const folder of Object.values(mounts)) mkdirSync(folder);
    writeFileSync(join(root, "click.py"), CLICK_TARGET_SCRIPT);
    writeFileSync(join(root, "pictures.py"), PICTURES);
    writeFileSync(join(root, "after.py"), AFTER);
  });
  afterAll(() => { rmSync(root, { recursive: true, force: true }); });

  const drive = async (script: string) => (await run(python, ["-I", join(root, script), join(root, "click.py"), JSON.stringify(mounts)])).stdout.trim();

  const leftovers = async () => {
    const script = clean.leftoversScript(DOG, UID, { places, scratch: clean.DOG_SCRATCH.map((folder) => mounts[folder]!), owner: process.getuid!() });
    return clean.readLeftovers((await run("bash", ["-c", script])).stdout);
  };

  it("counts as a dog's /tmp the folder in its place that is bound there", () => {
    expect(readFileSync(join(computers, "container/enter-dog"), "utf8")).toContain('mount --bind "$1/tmp" /tmp\n');
  });

  it("keeps one picture for the dog, which the leftover check does not count", async () => {
    expect(JSON.parse(await drive("pictures.py"))).toEqual({ newest: "same", replaced: "no-look", "another display": "no-look" });
    expect(await drive("after.py")).toBe("no-look");

    expect(await leftovers()).toEqual({ found: [], count: 0 });
    expect(Object.entries(mounts).flatMap(([folder, held]) => readdirSync(held).map((name) => join(folder, name)))).toEqual([`/tmp/laterdog-click-${process.getuid!()}`]);
  });

  it("is checked by a script that does see a file of the dog's in shared memory", async () => {
    const held = join(mounts["/dev/shm"]!, "kept");
    writeFileSync(held, "x");
    try {
      expect(await leftovers()).toEqual({ found: [{ kind: "file", path: held }], count: 1 });
    } finally {
      rmSync(held);
    }
  });
});
