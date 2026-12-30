import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { DATA_DIR } from "../config.ts";
import { workspaceDir } from "../workspace.ts";
import { carryEngineNotes, type NotesDog } from "./carry-engine-notes.ts";
import { claudeProjectSlug } from "./claude-project.ts";

let root = "";
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "laterdog-engine-notes-")));
  mkdirSync(DATA_DIR, { recursive: true });
  rmSync(join(DATA_DIR, "engine-notes-carried.json"), { force: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const write = (file: string, text: string) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
  return file;
};
const folder = (...parts: string[]) => {
  const path = join(root, ...parts);
  mkdirSync(path, { recursive: true });
  return path;
};
const notesDir = (cwd: string) => join(root, "claude", "projects", claudeProjectSlug(cwd), "memory");
const note = (cwd: string, text: string, name = "MEMORY.md") => write(join(notesDir(cwd), name), text);
const newDog = (folders: string[] = [], keepsMemory = true) => ({ id: randomUUID(), keepsMemory, folders, chats: [] as string[] });
const chatFolder = (dog: ReturnType<typeof newDog>) => {
  const chat = randomUUID();
  dog.chats.push(chat);
  return join(DATA_DIR, "task-workspaces", dog.id, chat);
};
const remembered = (dog: NotesDog): string => {
  const read = (dir: string): string => !existsSync(dir) ? "" : readdirSync(dir, { withFileTypes: true })
    .map((entry) => entry.isDirectory() ? read(join(dir, entry.name)) : readFileSync(join(dir, entry.name), "utf8")).join("\n");
  return read(workspaceDir(dog.id));
};
const carry = (dogs: NotesDog[], sharedFolders: string[] = []) => carryEngineNotes({
  dataDir: DATA_DIR, home: process.env.HOME!, claudeDirs: [join(root, "claude")], codexHomes: [join(root, "codex")], dogs, sharedFolders,
});

it("gives a dog only the notes of folders it alone has worked in", async () => {
  const own = folder("own-project");
  const shared = folder("shared-project");
  const room = folder("room-project");
  const repo = folder("repo");
  folder("repo", ".git");
  const soloRepo = folder("solo-repo");
  folder("solo-repo", ".git");
  const worktree = folder("worktree");
  write(join(worktree, ".git"), `gitdir: ${join(repo, ".git", "worktrees", "worktree")}\n`);
  const linked = folder("linked-project");
  const scout = newDog([own, shared, room, repo, linked, folder("solo-repo", "sub"), process.env.HOME!]);
  const other = newDog([shared, worktree]);
  const originals = [
    note(chatFolder(scout), "- scout-chat"),
    note(chatFolder(scout), "- scout-topic", "orders.md"),
    note(join(DATA_DIR, "workspaces", other.id), "- other-room"),
    note(own, "- own-project"),
    note(soloRepo, "- solo-repo"),
    note(shared, "- shared-project"),
    note(room, "- room-project"),
    note(repo, "- shared-repo"),
    note(process.env.HOME!, "- person-home"),
  ];
  const otherChat = note(chatFolder(other), "- other-chat");
  symlinkSync(otherChat, join(dirname(originals[0]!), "peek.md"));
  mkdirSync(dirname(notesDir(linked)), { recursive: true });
  symlinkSync(dirname(otherChat), notesDir(linked));

  await carry([scout, other], [room]);

  const mine = remembered(scout);
  for (const kept of ["scout-chat", "scout-topic", "own-project", "solo-repo"]) expect(mine).toContain(kept);
  for (const kept of ["other-", "shared-", "room-project", "person-home"]) expect(mine).not.toContain(kept);
  expect(remembered(other)).toContain("other-chat");
  expect(remembered(other)).not.toMatch(/scout-|own-project|shared-|solo-repo|other-room/);
  expect(readFileSync(join(workspaceDir(scout.id), "MEMORY.md"), "utf8")).toContain("- scout-chat");
  for (const file of originals) expect(existsSync(file)).toBe(true);
});

it("copies once, waits for a dog whose memory is off, and leaves a later dog alone", async () => {
  const scout = newDog();
  const quiet = newDog([], false);
  note(chatFolder(scout), "- first fact");
  note(chatFolder(quiet), "- quiet fact");
  await carry([scout, quiet]);
  expect(remembered(quiet)).toBe("");

  rmSync(join(workspaceDir(scout.id), "memory", "claude-notes.md"));
  const later = newDog();
  note(chatFolder(later), "- later fact");
  await carry([scout, { ...quiet, keepsMemory: true }, later]);
  expect(existsSync(join(workspaceDir(scout.id), "memory", "claude-notes.md"))).toBe(false);
  expect(remembered(scout).split("first fact")).toHaveLength(2);
  expect(remembered(quiet)).toContain("quiet fact");
  expect(remembered(later)).toBe("");
});

it("copies a Codex chat summary only from a dog's own folder, never the merged notes", async () => {
  const project = folder("project");
  const scout = newDog([project]);
  const summary = (name: string, cwd: string, text: string) =>
    write(join(root, "codex", "memories", "rollout_summaries", name), `thread_id: t\ncwd: ${cwd}\n\n${text}\n`);
  summary("own.md", chatFolder(scout), "codex-own");
  summary("project.md", project, "codex-project");
  write(join(root, "codex", "memories", "MEMORY.md"), "- codex-merged");

  await carry([scout]);

  expect(remembered(scout)).toContain("codex-own");
  expect(remembered(scout)).not.toMatch(/codex-project|codex-merged/);
});

it("takes nothing from the folder group chats run in, or from a chat that is not one of the dog's own", async () => {
  const scout = newDog();
  const rooms = join(DATA_DIR, "workspaces", scout.id);
  scout.folders.push(rooms);
  const gone = join(DATA_DIR, "task-workspaces", scout.id, randomUUID());
  scout.folders.push(gone);
  note(chatFolder(scout), "- own-chat");
  note(rooms, "- room-turn");
  note(join(rooms, "project"), "- room-subfolder");
  note(gone, "- unlisted-chat");
  for (const [name, cwd] of [["room", rooms], ["unlisted", gone]] as const) {
    write(join(root, "codex", "memories", "rollout_summaries", `${name}.md`), `thread_id: ${randomUUID()}\ncwd: ${cwd}\n\n- ${name}-summary`);
  }

  await carry([scout]);

  expect(remembered(scout)).toContain("own-chat");
  expect(remembered(scout)).not.toMatch(/room-|unlisted-/);
});
