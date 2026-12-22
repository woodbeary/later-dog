import { describe, expect, it } from "vitest";
import type { WorkFolderEntry } from "../../shared/work-folder-store.ts";
import { mergeFolder, validateFolderHardlinks } from "./engine-folder-files.ts";
import type { FolderTree } from "./engine-folder-store.ts";

const dir = (mtimeMs = 1_000, mode = 0o755) => ({ kind: "dir" as const, mode, mtimeMs });
const file = (text: string, mtimeMs = 1_000, extra: { hardlink?: string } = {}) => ({ kind: "file" as const, mode: 0o644, mtimeMs, size: text.length, sha256: text, contents: text, ...extra });

function tree(entries: Record<string, ReturnType<typeof dir> | ReturnType<typeof file>>): FolderTree {
  return { mode: 0o755, mtimeMs: 0, entries: new Map(Object.entries(entries).map(([path, entry]) => [path, { path, ...entry } as WorkFolderEntry])) };
}

const merged = (base: FolderTree, local: FolderTree, remote: FolderTree) => [...mergeFolder(base, local, remote).entries.keys()].sort();

const project = () => ({
  app: dir(),
  "app/docs": dir(),
  "app/docs/STATUS.md": file("old"),
  "app/main.ts": file("main"),
  "README.md": file("readme"),
});

describe("a folder one side deleted while the other side changed something in it", () => {
  const changed = () => tree({ ...project(), app: dir(2_000), "app/docs": dir(2_000), "app/docs/STATUS.md": file("new", 2_000) });
  const deleted = () => tree({ "README.md": file("readme"), "app.new": file("added") });

  it("comes back whole, whichever side deleted it, and the rest of both sides' work goes through", () => {
    const whole = ["README.md", "app", "app.new", "app/docs", "app/docs/STATUS.md", "app/main.ts"];
    expect(merged(tree(project()), deleted(), changed())).toEqual(whole);
    expect(merged(tree(project()), changed(), deleted())).toEqual(whole);
    expect(mergeFolder(tree(project()), deleted(), changed()).entries.get("app/docs/STATUS.md")).toMatchObject({ sha256: "new" });
  });

  it("comes back when the other side only added a file in it", () => {
    const added = tree({ ...project(), app: dir(2_000), "app/new.txt": file("new") });
    expect(merged(tree(project()), tree({ "README.md": file("readme") }), added)).toContain("app/main.ts");
    expect(merged(tree(project()), tree({ "README.md": file("readme") }), added)).toContain("app/new.txt");
  });

  it("brings back only the deleted part when the folders above it are still on both sides", () => {
    const local = tree({ app: dir(3_000), "app/main.ts": file("main"), "README.md": file("readme") });
    const remote = tree({ ...project(), "app/docs": dir(2_000), "app/docs/STATUS.md": file("new", 2_000) });
    expect(merged(tree(project()), local, remote)).toEqual(["README.md", "app", "app/docs", "app/docs/STATUS.md", "app/main.ts"]);
  });

  it("stays deleted when only a folder's time moved", () => {
    const touched = tree({ ...project(), app: dir(9_000), "app/docs": dir(9_000) });
    expect(merged(tree(project()), tree({ "README.md": file("readme") }), touched)).toEqual(["README.md"]);
  });

  it("keeps a single deleted file that the other side rewrote", () => {
    const base = tree({ notes: file("one") });
    expect(mergeFolder(base, tree({}), tree({ notes: file("two", 2_000) })).entries.get("notes")).toMatchObject({ sha256: "two" });
    expect(mergeFolder(base, tree({ notes: file("two", 2_000) }), tree({})).entries.get("notes")).toMatchObject({ sha256: "two" });
  });

  it("returns a hard link as a file of its own when its original was deleted or rewritten", () => {
    const linked = { a: file("same"), pack: dir(), "pack/twin": file("same", 1_000, { hardlink: "a" }) };
    const added = tree({ ...linked, pack: dir(2_000), "pack/more": file("more") });
    const gone = mergeFolder(tree(linked), tree({}), added);
    expect([...gone.entries.keys()].sort()).toEqual(["pack", "pack/more", "pack/twin"]);
    expect(gone.entries.get("pack/twin")).not.toHaveProperty("hardlink");
    const rewritten = mergeFolder(tree(linked), tree({ a: file("new", 2_000) }), added);
    expect(rewritten.entries.get("a")).toMatchObject({ sha256: "new" });
    expect(rewritten.entries.get("pack/twin")).toMatchObject({ sha256: "same" });
    expect(rewritten.entries.get("pack/twin")).not.toHaveProperty("hardlink");
    expect(() => validateFolderHardlinks(rewritten)).not.toThrow();
    expect(mergeFolder(tree(linked), tree({ a: file("same") }), added).entries.get("pack/twin")).toHaveProperty("hardlink", "a");
  });

  it("lets a deletion win where all that changed is that a link lost its original", () => {
    const base = tree({ a: file("same"), pack: dir(), "pack/twin": file("same", 1_000, { hardlink: "a" }) });
    const without = tree({ pack: dir(2_000), "pack/twin": file("same") });
    expect(merged(base, tree({ a: file("same") }), without)).toEqual([]);
  });

  it("takes a folder's new mode from one side and its new contents from the other", () => {
    const base = tree({ app: dir(), "app/a": file("a") });
    const shut = tree({ app: dir(1_000, 0o700), "app/a": file("a") });
    const grown = tree({ app: dir(2_000), "app/a": file("a"), "app/b": file("b") });
    for (const [local, remote] of [[shut, grown], [grown, shut]] as const) {
      const result = mergeFolder(base, local, remote);
      expect(result.entries.get("app")).toMatchObject({ mode: 0o700, mtimeMs: 2_000 });
      expect([...result.entries.keys()].sort()).toEqual(["app", "app/a", "app/b"]);
    }
    expect(() => mergeFolder(base, shut, tree({ app: dir(2_000, 0o750), "app/a": file("a") }))).toThrow("changed on both");
  });

  it("still stops when both sides changed one file", () => {
    const base = tree({ notes: file("one") });
    expect(() => mergeFolder(base, tree({ notes: file("two", 2_000) }), tree({ notes: file("three", 3_000) }))).toThrow("changed on both");
  });
});

describe("any mix of edits and deletions that never touch the same entry twice", () => {
  const paths = ["a", "a/b", "a/b/c", "a/b/d", "a/e", "f", "f/g", "h"];
  const folders = new Set(["a", "a/b", "f"]);
  let seed = 11;
  const random = (below: number) => (seed = (seed * 48271) % 2147483647) % below;
  const above = (path: string) => path.split("/").slice(0, -1).map((_, i, names) => names.slice(0, i + 1).join("/"));
  const start = () => tree(Object.fromEntries(paths.map((path) => [path, folders.has(path) ? dir() : file(`base ${path}`)])));

  function side(base: FolderTree, label: string, editable: (path: string) => boolean): FolderTree {
    const entries = new Map(base.entries);
    for (const path of paths) {
      if (!entries.has(path) || random(4) !== 0) continue;
      for (const other of entries.keys()) if (other === path || other.startsWith(`${path}/`)) entries.delete(other);
    }
    for (const path of paths) {
      const entry = entries.get(path);
      if (!entry || entry.kind !== "file" || !editable(path) || random(3) !== 0) continue;
      entries.set(path, { ...entry, sha256: `${label} ${path}`, contents: `${label} ${path}`, size: 9, mtimeMs: 2_000 });
      for (const holder of above(path)) entries.set(holder, { ...entries.get(holder)!, mtimeMs: 2_000 });
    }
    return { ...base, entries };
  }

  it("loses no change, leaves no orphan, and only removes what was deleted", () => {
    for (let round = 0; round < 20_000; round++) {
      const base = start();
      const local = side(base, "local", (path) => path < "a/e");
      const remote = side(base, "remote", (path) => path >= "a/e");
      const result = mergeFolder(base, local, remote).entries;
      for (const [label, other] of [["local", local], ["remote", remote]] as const)
        for (const [path, entry] of other.entries)
          if (entry.kind === "file" && entry.sha256!.startsWith(label)) expect(result.get(path), `round ${round} ${path}`).toEqual(entry);
      for (const path of result.keys()) for (const holder of above(path)) expect(result.get(holder)?.kind, `round ${round} ${path}`).toBe("dir");
      for (const path of base.entries.keys()) {
        if (result.has(path)) continue;
        expect(local.entries.has(path) && remote.entries.has(path), `round ${round} ${path} vanished`).toBe(false);
      }
      for (const path of result.keys()) expect(local.entries.has(path) || remote.entries.has(path), `round ${round} ${path} invented`).toBe(true);
    }
  });
});
