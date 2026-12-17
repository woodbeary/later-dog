import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { FOLDER_NOT_SAVED, FOLDER_PICTURE_BYTES, folderAction, folderGlob, pictureKind, type FolderRun } from "./dog-folder.ts";
import { createMountGuard, MountDown } from "./mount-guard.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function folder() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "ld-folder-")));
  dirs.push(base);
  const work = join(base, "work");
  const other = join(base, "other");
  mkdirSync(join(work, "src"), { recursive: true });
  mkdirSync(join(work, "node_modules", "x"), { recursive: true });
  mkdirSync(other);
  writeFileSync(join(work, "notes.md"), "# Notes\nbuy milk\n");
  writeFileSync(join(work, "src", "app.ts"), "export const answer = 41;\n");
  writeFileSync(join(work, "node_modules", "x", "index.js"), "answer\n");
  writeFileSync(join(other, "secret.txt"), "not yours\n");
  const ran: string[] = [];
  const run: FolderRun = (path, op) => { ran.push(path); return op(); };
  return { base, work, other, run, ran, roots: [work] };
}

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

it("lists, reads and searches the dog's own folder, every call through the guard", async () => {
  const f = folder();
  const listed = await folderAction({ action: "list" }, f.roots, f.run);
  expect(listed.text).toContain("file notes.md");
  expect(listed.text).toContain("dir  src");
  const read = await folderAction({ action: "read", path: "notes.md" }, f.roots, f.run);
  expect(read.text).toContain(`sha256 ${sha("# Notes\nbuy milk\n")}`);
  expect(read.text).toContain("buy milk");
  const found = await folderAction({ action: "search", pattern: "answer" }, f.roots, f.run);
  expect(found.text).toBe("src/app.ts:1: export const answer = 41;");
  expect((await folderAction({ action: "search", pattern: "milk", glob: "*.ts" }, f.roots, f.run)).text).toBe("No matches.");
  expect(f.ran.every((path) => path.startsWith(f.work))).toBe(true);
});

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0]);
const GIF = Buffer.from("GIF89a\u0001\u0000\u0001\u0000", "latin1");
const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.from([4, 0, 0, 0]), Buffer.from("WEBPVP8 ")]);

it("shows a picture kept in the dog's folder as a picture, whatever its name says", async () => {
  const f = folder();
  mkdirSync(join(f.work, "screenshots"));
  writeFileSync(join(f.work, "screenshots", "1-home.png"), PNG);
  writeFileSync(join(f.work, "photo.txt"), JPEG);
  const shown = await folderAction({ action: "read", path: "screenshots/1-home.png" }, f.roots, f.run);
  expect(shown).toEqual({ status: 200, text: `screenshots/1-home.png is a picture (${PNG.length} bytes, sha256 ${createHash("sha256").update(PNG).digest("hex")}), shown below.`, picture: { mimeType: "image/png", data: PNG.toString("base64") } });
  expect((await folderAction({ action: "read", path: "photo.txt" }, f.roots, f.run)).picture?.mimeType).toBe("image/jpeg");
  expect([PNG, JPEG, GIF, WEBP, Buffer.from("# Notes\n"), Buffer.from([0, 1, 2, 3]), Buffer.alloc(0)].map(pictureKind)).toEqual(["image/png", "image/jpeg", "image/gif", "image/webp", null, null, null]);
});

it("names a picture too big to show and still says a file that is neither text nor a picture is binary", async () => {
  const f = folder();
  const big = Buffer.concat([PNG, Buffer.alloc(FOLDER_PICTURE_BYTES)]);
  writeFileSync(join(f.work, "big.png"), big);
  writeFileSync(join(f.work, "app.bin"), Buffer.from([1, 0, 2, 0]));
  const refused = await folderAction({ action: "read", path: "big.png" }, f.roots, f.run);
  expect(refused.picture).toBeUndefined();
  expect(refused.text).toBe(`big.png is a picture (${big.length} bytes, sha256 ${createHash("sha256").update(big).digest("hex")}), too big to show: the most is ${FOLDER_PICTURE_BYTES} bytes.`);
  const binary = await folderAction({ action: "read", path: "app.bin" }, f.roots, f.run);
  expect(binary.text).toContain("app.bin is a binary file (4 bytes");
  expect(binary.picture).toBeUndefined();
});

it("writes new files, refuses to overwrite blind, edits exactly and deletes", async () => {
  const f = folder();
  expect((await folderAction({ action: "write", path: "plans/today.md", content: "one\n" }, f.roots, f.run)).text).toContain("Created plans/today.md");
  expect(readFileSync(join(f.work, "plans", "today.md"), "utf8")).toBe("one\n");
  const blind = await folderAction({ action: "write", path: "notes.md", content: "gone" }, f.roots, f.run);
  expect(blind.status).toBe(409);
  const over = await folderAction({ action: "write", path: "notes.md", content: "new", expected_sha256: sha("# Notes\nbuy milk\n") }, f.roots, f.run);
  expect(over.text).toContain("Replaced notes.md");
  const edited = await folderAction({ action: "edit", path: "src/app.ts", old_text: "41", new_text: "42" }, f.roots, f.run);
  expect(edited.status).toBe(200);
  expect(readFileSync(join(f.work, "src", "app.ts"), "utf8")).toBe("export const answer = 42;\n");
  expect((await folderAction({ action: "edit", path: "src/app.ts", old_text: "nope", new_text: "x" }, f.roots, f.run)).status).toBe(409);
  expect((await folderAction({ action: "delete", path: "plans" }, f.roots, f.run)).status).toBe(409);
  await folderAction({ action: "delete", path: "plans/today.md" }, f.roots, f.run);
  expect((await folderAction({ action: "delete", path: "plans" }, f.roots, f.run)).text).toBe("Deleted plans.");
  expect(existsSync(join(f.work, "plans"))).toBe(false);
  expect((await folderAction({ action: "delete", path: "." }, f.roots, f.run)).status).toBe(403);
});

it("keeps every path inside the dog's folders, links included", async () => {
  const f = folder();
  expect((await folderAction({ action: "read", path: "../other/secret.txt" }, f.roots, f.run)).status).toBe(403);
  expect((await folderAction({ action: "read", path: join(f.other, "secret.txt") }, f.roots, f.run)).status).toBe(403);
  symlinkSync(f.other, join(f.work, "escape"));
  expect((await folderAction({ action: "read", path: "escape/secret.txt" }, f.roots, f.run)).status).toBe(403);
  const outside = await folderAction({ action: "write", path: "escape/new.txt", content: "x" }, f.roots, f.run);
  expect(outside.status).toBe(403);
  expect(outside.error).toMatch(/^Not saved: /);
  expect(existsSync(join(f.other, "new.txt"))).toBe(false);
  expect((await folderAction({ action: "read", path: join(f.other, "secret.txt") }, [f.work, f.other], f.run)).text).toContain("not yours");
  expect((await folderAction({ action: "list" }, [], f.run)).status).toBe(409);
  expect((await folderAction({ action: "chmod" }, f.roots, f.run)).status).toBe(400);
});

it("answers 503 when the dog's folder is not answering instead of holding the home", async () => {
  const f = folder();
  const guard = createMountGuard({ roots: () => [f.base], timeoutMs: 50, coolMs: 60_000 });
  const stuck: FolderRun = (path, op) => guard.run(path, () => new Promise((resolve) => setTimeout(resolve, 10_000)).then(op));
  const began = Date.now();
  const first = await folderAction({ action: "read", path: "notes.md" }, f.roots, stuck);
  expect(first.status).toBe(503);
  const write = await folderAction({ action: "write", path: "new.md", content: "x" }, f.roots, stuck);
  expect(write).toEqual({ status: 503, error: FOLDER_NOT_SAVED });
  const second = await folderAction({ action: "list" }, f.roots, stuck);
  expect(second.status).toBe(503);
  expect(Date.now() - began).toBeLessThan(2_000);
  expect(new MountDown("x").code).toBe("EMOUNTDOWN");
});

it("matches globs by name or by path", () => {
  expect(folderGlob("*.ts").test("src/app.ts")).toBe(true);
  expect(folderGlob("*.ts").test("src/app.tsx")).toBe(false);
  expect(folderGlob("src/**/*.md").test("src/a/b/c.md")).toBe(true);
  expect(folderGlob("src/*.md").test("src/a/c.md")).toBe(false);
});

it("answers that a chat's new folder is empty and names the dog's other folders", async () => {
  const f = folder();
  const fresh = join(f.base, "chat");
  const answer = await folderAction({ action: "list" }, [fresh, f.work], f.run);
  expect(answer).toEqual({ status: 200, text: `. is empty.\nYour other folders: ${f.work}` });
  expect((await folderAction({ action: "list" }, [f.work, fresh], f.run)).text).toContain(`Your other folders: ${fresh}`);
});
