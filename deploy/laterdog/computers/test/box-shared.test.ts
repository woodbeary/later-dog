import { afterEach, describe, expect, it } from "vitest";
import { COPY_COOKIES, SHARED_TOOLS, checkSite, checkTools } from "../container/box-shared.mjs";
import { boxRoute } from "../src/box-routes";

const childProcessModule = "node:child_process";
const fsModule = "node:fs";
const osModule = "node:os";
const pathModule = "node:path";
const processModule = "node:process";
const { execFileSync, spawnSync } = await import(childProcessModule);
const { mkdirSync, mkdtempSync, rmSync } = await import(fsModule);
const { tmpdir } = await import(osModule);
const { join } = await import(pathModule);
const { getuid } = await import(processModule);

const scratch: string[] = [];
afterEach(() => { for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const python = spawnSync("python3", ["-c", "import sqlite3"]).status === 0;
const SCHEMA = "CREATE TABLE cookies(creation_utc INTEGER NOT NULL, host_key TEXT NOT NULL, top_frame_site_key TEXT NOT NULL, name TEXT NOT NULL, value TEXT NOT NULL, encrypted_value BLOB NOT NULL, path TEXT NOT NULL, UNIQUE (host_key, top_frame_site_key, name, path))";

function profile(root: string, dog: string, rows: Array<[string, string]>): string {
  const dir = join(root, dog, "chromium");
  mkdirSync(join(dir, "Default", "Network"), { recursive: true });
  const insert = rows.map(([host, name]) => `INSERT INTO cookies VALUES (1, '${host}', '', '${name}', '', x'763130', '/');`).join("");
  execFileSync("python3", ["-c", `import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); c.executescript(sys.argv[2]); c.commit()`, join(dir, "Default", "Network", "Cookies"), SCHEMA + ";" + insert]);
  return dir;
}

const names = (dir: string) => execFileSync("python3", ["-c", "import sqlite3,sys; print(sorted(h+':'+n for h,n in sqlite3.connect(sys.argv[1]).execute('select host_key,name from cookies')))", join(dir, "Default", "Network", "Cookies")], { encoding: "utf8" }).trim();

describe("the box's shared layer", () => {
  it("installs only listed shared tools and names one real site at a time", () => {
    expect(checkTools("apt", ["jq", "pandoc"])).toBeNull();
    expect(checkTools("apt", ["nmap"])).toMatch(/Not on the shared list/);
    expect(checkTools("apt", ["jq; rm -rf /"])).toMatch(/Not on the shared list/);
    expect(checkTools("pip", ["x"])).toMatch(/apt or npm/);
    expect(checkTools("npm", [])).toMatch(/one to ten/);
    expect(SHARED_TOOLS.apt).not.toContain("sudo");
    expect(checkSite("github.com")).toBeNull();
    for (const bad of ["com", "*.github.com", "github.com.", "../etc", 7]) expect(checkSite(bad)).not.toBeNull();
    expect(boxRoute("POST", "/v1/box/shared/tools")).toEqual({ op: "installTools" });
    expect(boxRoute("GET", "/v1/box/shared/tools")).toEqual({ op: "sharedTools" });
    expect(boxRoute("POST", "/v1/box/desktops/dog-a/share-login")).toEqual({ op: "shareLogin", dog: "dog-a" });
    expect(boxRoute("GET", "/v1/box/desktops/dog-a/share-login")).toEqual({ op: "method_not_allowed", allow: ["POST"] });
  });

  it.skipIf(!python)("copies only the named site's cookies from one dog's browser to the others, and nothing else", () => {
    const root = mkdtempSync(join(tmpdir(), "box-shared-"));
    scratch.push(root);
    const source = profile(root, "dog-a", [["github.com", "session"], [".github.com", "user"], ["api.github.com", "token"], ["bank.example", "secret"], ["notgithub.com", "x"]]);
    const other = profile(root, "dog-b", [["github.com", "old"], ["mail.example", "mine"]]);
    const fresh = join(root, "dog-c", "chromium");
    mkdirSync(fresh, { recursive: true });
    const uid: number = getuid?.() ?? 0;
    const out = execFileSync("python3", ["-I", "-c", COPY_COOKIES, source, "github.com", JSON.stringify([{ profile: other, uid }, { profile: fresh, uid }])], { encoding: "utf8" });
    expect(JSON.parse(out.trim())).toEqual({ cookies: 3, copied: { "dog-b": 3, "dog-c": 3 } });
    expect(names(other)).toBe("['.github.com:user', 'api.github.com:token', 'github.com:session', 'mail.example:mine']");
    expect(names(fresh)).toBe("['.github.com:user', 'api.github.com:token', 'github.com:session']");
    expect(names(source)).toContain("bank.example:secret");
    const none = spawnSync("python3", ["-I", "-c", COPY_COOKIES, source, "nowhere.example", "[]"], { encoding: "utf8" });
    expect(none.status).toBe(4);
  });
});
