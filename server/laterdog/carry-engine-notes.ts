import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { writeFileAtomic } from "../atomic.ts";
import { journalMemoryWrite } from "../memory-journal.ts";
import { readMemoryDoc } from "../memory-store.ts";
import { redactSecretsInText } from "../redact.ts";
import { ensureWorkspaceReady, MEMORY_MAX_BYTES, MEMORY_MAX_LINES, memoryFilesReady } from "../workspace.ts";
import { claudeProjectSlug } from "./claude-project.ts";

const NOTE_MAX_BYTES = 200 * 1024;
const MARKER = "engine-notes-carried.json";
const NOBODY = "";

type Engine = "Claude" | "Codex";

interface Note {
  name: string;
  text: string;
  changed: number;
}

export interface NotesDog {
  id: string;
  keepsMemory: boolean;
  folders: ReadonlyArray<string | null | undefined>;
  roomNotes: boolean;
  chats: readonly string[] | null;
}

export interface EngineNoteSources {
  dataDir: string;
  home: string;
  claudeDirs: readonly string[];
  codexHomes: readonly string[];
  dogs: readonly NotesDog[];
  sharedFolders: ReadonlyArray<string | null | undefined>;
  ready?: (botId: string) => Promise<boolean>;
}

async function aliases(path: string): Promise<string[]> {
  const plain = resolve(path);
  return [...new Set([plain, await realpath(plain).catch(() => plain)])];
}

async function repositoryRoot(folder: string): Promise<string> {
  for (let dir = resolve(folder); ; dir = dirname(dir)) {
    const git = await lstat(join(dir, ".git")).catch(() => null);
    if (git?.isDirectory()) return dir;
    if (git?.isFile()) {
      const link = /^gitdir: (.+)$/m.exec(await readFile(join(dir, ".git"), "utf8").catch(() => ""))?.[1]?.trim();
      return (link && /^(.+)[\\/]\.git[\\/]worktrees[\\/][^\\/]+$/.exec(resolve(dir, link))?.[1]) || dir;
    }
    if (dirname(dir) === dir) return resolve(folder);
  }
}

async function folderOwners(sources: EngineNoteSources) {
  const dataDirs = await aliases(sources.dataDir);
  const homes = await aliases(sources.home);
  const used = new Map<string, Set<string>>();
  const claim = async (folder: string | null | undefined, owner: string) => {
    if (!folder) return;
    for (const path of [...await aliases(folder), ...await aliases(await repositoryRoot(folder))]) {
      const slug = claudeProjectSlug(path);
      const owners = used.get(slug) ?? new Set<string>();
      owners.add(owner);
      const holdsEveryone = homes.includes(path) || dataDirs.some((data) => `${data}${sep}`.startsWith(path.endsWith(sep) ? path : `${path}${sep}`));
      if (holdsEveryone) owners.add(NOBODY);
      used.set(slug, owners);
    }
  };
  for (const dog of sources.dogs) for (const folder of dog.folders) await claim(folder, dog.id);
  for (const folder of sources.sharedFolders) await claim(folder, NOBODY);

  const dataSlugs = dataDirs.map(claudeProjectSlug);
  const ownFolderOf = (slug: string) => sources.dogs.filter((dog) => {
    const id = claudeProjectSlug(dog.id);
    return dataSlugs.some((data) => slug.endsWith(`${data}-workspaces-${id}`) || slug.includes(`${data}-task-workspaces-${id}-`));
  }).map((dog) => dog.id);
  const mayCarry = (slug: string, dog: NotesDog) => dataSlugs.every((data) => {
    const id = claudeProjectSlug(dog.id);
    if (!dog.roomNotes && slug.endsWith(`${data}-workspaces-${id}`)) return false;
    const chats = `${data}-task-workspaces-${id}-`;
    return dog.chats === null || !slug.includes(chats) || dog.chats.some((chat) => slug.endsWith(`${chats}${claudeProjectSlug(chat)}`));
  });
  const onlyDog = (slug: string) => {
    const owners = new Set([...used.get(slug) ?? [], ...ownFolderOf(slug)]);
    const [only] = owners;
    const dog = owners.size === 1 ? sources.dogs.find((candidate) => candidate.id === only) : undefined;
    return dog && mayCarry(slug, dog) ? dog.id : undefined;
  };
  return { onlyDog, ownFolderOf };
}

async function markdown(dir: string, under = ""): Promise<Note[]> {
  if (!(await lstat(dir).catch(() => null))?.isDirectory()) return [];
  const notes: Note[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) notes.push(...await markdown(path, `${under}${entry.name}/`));
    else if (entry.isFile() && entry.name.endsWith(".md")) {
      const info = await lstat(path);
      if (info.nlink > 1 || info.size > NOTE_MAX_BYTES) {
        console.warn(`[engine notes] left in place, too large or linked from elsewhere: ${path}`);
        continue;
      }
      const text = (await readFile(path, "utf8")).trim();
      if (text) notes.push({ name: `${under}${entry.name}`, text, changed: info.mtimeMs });
    }
  }
  return notes;
}

async function subfolders(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
}

async function distinct(folders: readonly string[]): Promise<string[]> {
  return [...new Set(await Promise.all(folders.map((folder) => realpath(folder).catch(() => resolve(folder)))))];
}

async function oldNotes(sources: EngineNoteSources): Promise<Map<string, Map<Engine, Note[]>>> {
  const { onlyDog, ownFolderOf } = await folderOwners(sources);
  const added = (await subfolders(join(sources.dataDir, "providers"))).map((name) => join(sources.dataDir, "providers", name));
  const found = new Map<string, Map<Engine, Note[]>>();
  const give = (botId: string, engine: Engine, notes: Note[]) => {
    if (!notes.length) return;
    const mine = found.get(botId) ?? new Map<Engine, Note[]>();
    mine.set(engine, [...mine.get(engine) ?? [], ...notes]);
    found.set(botId, mine);
  };

  for (const configDir of await distinct([...sources.claudeDirs, ...added])) {
    const projects = join(configDir, "projects");
    for (const slug of await subfolders(projects)) {
      const botId = onlyDog(slug);
      if (botId) give(botId, "Claude", await markdown(join(projects, slug, "memory")));
    }
  }

  for (const codexHome of await distinct([...sources.codexHomes, ...added])) {
    for (const memories of ["memories", "memories_v2"]) {
      for (const note of await markdown(join(codexHome, memories, "rollout_summaries"))) {
        const cwd = /^cwd: (.+)$/m.exec(note.text.split("\n\n")[0]!)?.[1]?.trim();
        if (!cwd) continue;
        const slug = claudeProjectSlug(cwd);
        const botId = onlyDog(slug);
        if (botId && ownFolderOf(slug).includes(botId)) give(botId, "Codex", [note]);
      }
    }
  }
  return found;
}

const WRITTEN = { actor: "import", via: "engine notes" } as const;

async function saveTopics(botId: string, engine: Engine, notes: readonly Note[]): Promise<string[]> {
  const pages = [""];
  for (const note of notes) {
    const block = `## ${note.name}\n\n${note.text}\n\n`;
    if (pages.at(-1) && Buffer.byteLength(pages.at(-1) + block) > NOTE_MAX_BYTES) pages.push("");
    pages[pages.length - 1] += block;
  }
  const saved: string[] = [];
  let number = 1;
  for (const page of pages) {
    const text = `# Notes carried over from ${engine}\n\n${page}`;
    for (;; number++) {
      const path = `memory/${engine.toLowerCase()}-notes${number === 1 ? "" : `-${number}`}.md`;
      const current = await readMemoryDoc(botId, path);
      if (current.exists && current.text !== redactSecretsInText(text)) continue;
      if (!current.exists) await journalMemoryWrite(botId, path, text, WRITTEN);
      saved.push(path);
      number++;
      break;
    }
  }
  return saved;
}

async function addToIndex(botId: string, engine: Engine, saved: readonly string[], indexes: readonly Note[]): Promise<void> {
  const heading = `## Notes carried over from ${engine}`;
  const index = await readMemoryDoc(botId, "MEMORY.md");
  if (index.text.includes(heading)) return;
  const pointer = `The full notes are in ${saved.join(", ")}.`;
  const lines = indexes.flatMap((note) => note.text.split("\n")).map((line) => line.trimEnd()).filter((line) => line && !line.startsWith("#"));
  const withSection = (section: string[]) => `${index.text.trimEnd()}\n\n${[heading, ...section, "", pointer].join("\n")}\n`;
  const section: string[] = [];
  for (const line of new Set(lines)) {
    const next = withSection([...section, line]);
    if (next.split("\n").length > MEMORY_MAX_LINES || Buffer.byteLength(next) > MEMORY_MAX_BYTES) break;
    section.push(line);
  }
  await journalMemoryWrite(botId, "MEMORY.md", withSection(section), { ...WRITTEN, expectedHash: index.hash });
}

async function keep(botId: string, engines: Map<Engine, Note[]>): Promise<void> {
  await ensureWorkspaceReady(botId);
  for (const [engine, all] of engines) {
    const newest = [...all].sort((a, b) => b.changed - a.changed || a.text.localeCompare(b.text));
    const notes = [...new Map(newest.map((note) => [note.text, note])).values()];
    const saved = await saveTopics(botId, engine, notes);
    await addToIndex(botId, engine, saved, engine === "Claude" ? notes.filter((note) => note.name === "MEMORY.md") : []);
  }
  await memoryFilesReady(botId);
}

export async function carryEngineNotes(sources: EngineNoteSources): Promise<void> {
  const marker = join(sources.dataDir, MARKER);
  const before: string[] | null = await readFile(marker, "utf8").then((text) => (JSON.parse(text) as { pending: string[] }).pending).catch(() => null);
  let pending = sources.dogs.map((dog) => dog.id).filter((id) => !before || before.includes(id));
  if (before && !pending.length) return;
  const found = await oldNotes(sources);
  for (const dog of sources.dogs) {
    if (!pending.includes(dog.id) || !dog.keepsMemory) continue;
    try {
      const mine = found.get(dog.id);
      if (mine) {
        if (sources.ready && !(await sources.ready(dog.id))) continue;
        await keep(dog.id, mine);
        console.log(`[engine notes] carried into ${dog.id}'s memory`);
      }
      pending = pending.filter((id) => id !== dog.id);
    } catch (error) {
      console.warn(`[engine notes] could not carry ${dog.id}'s notes: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  writeFileAtomic(marker, JSON.stringify({ pending }));
}
