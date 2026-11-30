import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { workFolderAuthority, workFolderBaseUrl, WORK_FOLDER_ACCESS_MS, type WorkFolderGrant } from "../../shared/work-folder-store.ts";
import { uploadChanged, visitFolder } from "./engine-folder-files.ts";
import { FolderStore } from "./engine-folder-store.ts";

export interface FolderSeed {
  dirs: string[];
  files: { name: string; text: string }[];
}

export type SeedOutcome = "seeded" | "no-root" | "not-empty" | "raced";

export const HOME_SEED_GUEST = "cmp_home";

export async function ownerFolderStore(origin: string, bootstrap: string, owner: string, folderId: string, now = Date.now()): Promise<FolderStore> {
  const grant: WorkFolderGrant = {
    baseUrl: workFolderBaseUrl(origin, owner, folderId),
    guestId: HOME_SEED_GUEST,
    accessToken: await workFolderAuthority(bootstrap, owner, folderId),
    expiresAt: now + WORK_FOLDER_ACCESS_MS,
    refreshToken: "none",
  };
  return new FolderStore(grant, () => {});
}

async function emptyHead(store: FolderStore) {
  const head = await store.head();
  if (!head) return "no-root" as const;
  if (head.state !== "live" || !head.manifest) return "not-empty" as const;
  const current = await store.tree(head.manifest);
  return current.entries.size ? "not-empty" as const : { revision: head.revision, mode: current.mode };
}

export async function seedEmptyFolder(store: FolderStore, seed: FolderSeed): Promise<SeedOutcome> {
  const staging = await mkdtemp(join(tmpdir(), "laterdog-new-folder-"));
  try {
    const uploaded = (async () => {
      for (const dir of seed.dirs) await mkdir(join(staging, dir), { recursive: true, mode: 0o700 });
      for (const file of seed.files) await writeFile(join(staging, file.name), file.text, { mode: 0o600 });
      const visit = await visitFolder(staging);
      await uploadChanged(store, staging, visit, visit.tree, { mode: visit.tree.mode, entries: new Map() });
      return visit.tree;
    })();
    const [empty, tree] = await Promise.all([emptyHead(store), uploaded]);
    if (typeof empty === "string") return empty;
    tree.mode = empty.mode;
    return await store.publish(tree, empty.revision) ? "seeded" : "raced";
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

export interface NewDogFolderSeed {
  origin: string;
  bootstrap: string;
  computerRunning(botId: string): Promise<boolean>;
  report(line: string): void;
}

export const SEEDED_REMEMBERED_MS = 2 * 60_000;
const seeding = new Map<string, Promise<boolean>>();
const seededAt = new Map<string, number>();

export function seedNewDogFolder(deps: NewDogFolderSeed, botId: string, seed: FolderSeed, now = Date.now): Promise<boolean> {
  const at = seededAt.get(botId);
  if (at !== undefined && now() - at < SEEDED_REMEMBERED_MS) return Promise.resolve(true);
  const running = seeding.get(botId);
  if (running) return running;
  const work = (async () => {
    const began = performance.now();
    if (await deps.computerRunning(botId)) return false;
    const outcome = await seedEmptyFolder(await ownerFolderStore(deps.origin, deps.bootstrap, botId, "dog"), seed);
    if (outcome !== "seeded") return false;
    seededAt.set(botId, now());
    for (const [id, when] of seededAt) if (now() - when >= SEEDED_REMEMBERED_MS) seededAt.delete(id);
    deps.report(`[folders] ${botId.slice(0, 8)} new folder written straight to storage in ${((performance.now() - began) / 1000).toFixed(1)} s, no computer needed`);
    return true;
  })().finally(() => seeding.delete(botId));
  seeding.set(botId, work);
  return work;
}
