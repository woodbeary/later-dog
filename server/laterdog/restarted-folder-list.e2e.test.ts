import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { WorkFolderLayout } from "../../shared/work-folder-layout.ts";
import { workFolderBaseUrl } from "../../shared/work-folder-store.ts";
import { coldViews } from "./cold-views.ts";
import { DurableFolderRead } from "./work-folder-durable-read.ts";
import type { FolderScope } from "./work-folder-locations.ts";
import { WorkFolderMountRouter } from "./work-folder-mount-router.ts";
import { WorkFolderNamespace } from "./work-folder-namespace.ts";
import { folderSavedInStorage } from "./work-folder-saved.ts";

const origin = "https://home.test.invalid";
const placement: WorkFolderLayout = { dogs: ["lab"], tasks: {}, projects: [], loose: { owner: "lab", members: [], names: [] }, links: {} };
const sha = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.unstubAllGlobals();
});

function storedDogFolder(notes: string) {
  const objects = new Map<string, Buffer>();
  const put = (value: string | Buffer) => {
    const bytes = Buffer.from(value);
    objects.set(sha(bytes), bytes);
    return sha(bytes);
  };
  const blob = put(notes);
  const chunks = put(JSON.stringify({ v: 1, kind: "chunks", hashes: [blob] }));
  const entries = put(JSON.stringify({ v: 1, kind: "entries", entries: [
    { path: "MEMORY.md", kind: "file", mode: 0o600, size: Buffer.byteLength(notes), sha256: blob, contents: chunks, mtimeMs: 1 },
    { path: "memory", kind: "dir", mode: 0o700, mtimeMs: 1 },
  ] }));
  const root = put(JSON.stringify({ v: 1, kind: "root", mode: 0o700, entries, mtimeMs: 1 }));
  return { objects, head: { revision: root, parent: null, manifest: root, state: "live" } };
}

function storage(folders: Record<string, ReturnType<typeof storedDogFolder>>) {
  const asked: string[] = [];
  const fetch = vi.fn(async (url: string, init: RequestInit = {}) => {
    asked.push(url);
    for (const [scope, folder] of Object.entries(folders)) {
      const [owner, id] = scope.split("/") as [string, string];
      const base = workFolderBaseUrl(origin, owner, id);
      if (!url.startsWith(base + "/")) continue;
      const rest = url.slice(base.length + 1);
      if (rest === "head") return Response.json(folder.head);
      const [kind, hash] = rest.split("/");
      const bytes = hash ? folder.objects.get(hash) : undefined;
      if ((kind === "manifests" || kind === "blobs") && bytes) {
        return init.method === "HEAD" ? new Response(null, { headers: { "content-length": String(bytes.length) } }) : new Response(new Uint8Array(bytes));
      }
      return Response.json({ error: "not_found" }, { status: 404 });
    }
    if (url.endsWith("/head")) return Response.json({ error: "never_published" }, { status: 404 });
    throw new Error("unexpected storage call " + url);
  });
  vi.stubGlobal("fetch", fetch);
  return asked;
}

function folderService(dir: string) {
  const names = new WorkFolderNamespace(placement, dir, join(dir, "visible"));
  const said: string[] = [];
  const open = vi.fn(async () => { throw new Error("a read must not start a computer"); });
  const cold = coldViews(async () => true, async (scope: FolderScope) => new DurableFolderRead(workFolderBaseUrl(origin, scope.owner, scope.id), "owner", 1000, 1000));
  const saved = (scope: FolderScope) => folderSavedInStorage((path) => fetch(workFolderBaseUrl(origin, scope.owner, scope.id) + path));
  const router = new WorkFolderMountRouter(names, open, async () => {}, 1000, 1000, (line) => said.push(line), cold, undefined, async () => {}, saved);
  const fs = (op: string, path: string, extra: Record<string, unknown> = {}) => router.dispatch({ op, path, root: "work-folders", ...extra });
  const readText = async (path: string) => {
    const opened = await fs("open", path, { flags: 0 });
    const read = await fs("read", path, { handle: opened.handle, offset: 0, size: 4096 });
    await fs("release", path, { handle: opened.handle });
    return Buffer.from(String(read.data), "base64").toString("utf8");
  };
  return { router, open, said, fs, readText };
}

it("reads the notes of a dog made after the folder list was first written, after the home restarts, without starting its computer", async () => {
  const dir = mkdtempSync(join(tmpdir(), "restarted-folder-list-"));
  dirs.push(dir);
  const notes = "# Memory\n- Jacob plays a game and is levelling a character.\n";
  const asked = storage({ "zeph/dog": storedDogFolder(notes) });
  const { router, open, said, fs, readText } = folderService(dir);
  expect((await fs("getattr", "dogs/zeph")).ok).toBe(true);
  expect(await readText("dogs/zeph/MEMORY.md")).toBe(notes);
  const listing = await fs("opendir", "dogs/zeph");
  const listed = (await fs("readdir", "dogs/zeph", { handle: listing.handle })).entries as { name: string }[];
  expect(listed.map((entry) => entry.name)).toEqual(["MEMORY.md", "memory"]);
  await fs("releasedir", "dogs/zeph", { handle: listing.handle });
  await expect(fs("getattr", "dogs/ghost/MEMORY.md")).rejects.toHaveProperty("code", "ENOENT");
  expect(open).not.toHaveBeenCalled();
  expect(asked.filter((url) => url === workFolderBaseUrl(origin, "zeph", "dog") + "/head").length).toBeGreaterThanOrEqual(1);
  expect(JSON.parse(readFileSync(join(dir, "work-folder-names.json"), "utf8")).dogs).toEqual(["lab", "zeph"]);
  expect(said).toEqual([`Work folder ${join(dir, "workspaces", "zeph")} was missing from the folder list; storage has it, so it is listed again`]);
  await router.close();
});

it("serves the folder list the restore brings back once it lands, without asking storage which dogs it holds", async () => {
  const dir = mkdtempSync(join(tmpdir(), "restarted-folder-list-"));
  dirs.push(dir);
  const notes = "# Memory\n- likes tea\n";
  const asked = storage({ "wow/dog": storedDogFolder(notes) });
  const { router, fs, readText } = folderService(dir);
  writeFileSync(join(dir, "work-folder-names.json"), JSON.stringify({ dogs: ["lab", "wow"], tasks: {} }));
  expect(await readText("dogs/wow/MEMORY.md")).toBe(notes);
  expect((await fs("mkdir", "dogs/new")).ok).toBe(true);
  expect(JSON.parse(readFileSync(join(dir, "work-folder-names.json"), "utf8")).dogs).toEqual(["lab", "wow", "new"]);
  expect(asked.filter((url) => url.endsWith("/head")).every((url) => url.startsWith(workFolderBaseUrl(origin, "wow", "dog")))).toBe(true);
  await router.close();
});
