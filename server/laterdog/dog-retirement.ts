import { workFolderAuthority, workFolderBaseUrl, type WorkFolderHead } from "../../shared/work-folder-store.ts";
import { changeRetiredDog, readRetiredDogs, type DogRetirement, type RetirementStep } from "./retired-dogs.ts";

export const RETIREMENT_RETRY_MS = 5 * 60_000;
const STORAGE_TIMEOUT_MS = 30_000;
const HEAD_TRIES = 4;

export interface FolderStorage {
  origin: string;
  bootstrap: string;
  send?: typeof fetch;
}

export interface DogRetirementDeps {
  file: string;
  storage: FolderStorage | null;
  dogExists(botId: string): boolean;
  computerIds(botId: string): Promise<string[]>;
  boxGuestId(botId: string): string;
  removeComputers(botId: string): Promise<string[]>;
  onBox(botId: string): boolean;
  clearBox(botId: string, folders: string[]): Promise<void>;
  leaveBox(botId: string): void;
  boxDogs?(): readonly string[];
  log?: (line: string) => void;
  now?: () => number;
}

export interface DogToRetire {
  id: string;
  threadIds: readonly string[];
}

export type FolderOutcome = "absent" | "already" | "removed";

export function dogFolderIds(dog: DogToRetire): string[] {
  return [...new Set(["dog", ...dog.threadIds.filter((thread) => /^[A-Za-z0-9_-]{1,123}$/.test(thread)).map((thread) => `task-${thread}`)])];
}

async function folderCall(storage: FolderStorage, botId: string, folderId: string) {
  const base = workFolderBaseUrl(storage.origin, botId, folderId);
  const headers = { authorization: `Bearer ${await workFolderAuthority(storage.bootstrap, botId, folderId)}`, "content-type": "application/json" };
  const send = storage.send ?? fetch;
  return (path: string, init: RequestInit = {}) => send(base + path, { ...init, headers, redirect: "error", signal: AbortSignal.timeout(STORAGE_TIMEOUT_MS) });
}

export async function revokeFolderGuests(storage: FolderStorage, botId: string, folderId: string, guests: readonly string[]): Promise<void> {
  const call = await folderCall(storage, botId, folderId);
  for (const guestId of new Set(guests)) {
    const answer = await call("/revoke", { method: "POST", body: JSON.stringify({ guestId, granteeBotId: botId }) });
    await answer.body?.cancel();
    if (!answer.ok && answer.status !== 404 && answer.status !== 409) throw new Error(`folder ${folderId}: revoking ${guestId} answered ${answer.status}`);
  }
}

export async function retireStoredFolder(storage: FolderStorage, botId: string, folderId: string): Promise<FolderOutcome> {
  const call = await folderCall(storage, botId, folderId);
  for (let attempt = 0; attempt < HEAD_TRIES; attempt += 1) {
    const reply = await call("/head");
    if (reply.status === 404) { await reply.body?.cancel(); return "absent"; }
    if (!reply.ok) { await reply.body?.cancel(); throw new Error(`folder ${folderId}: head answered ${reply.status}`); }
    const head = await reply.json() as WorkFolderHead;
    if (head.state === "tombstone") return "already";
    const committed = await call("/commit", { method: "POST", body: JSON.stringify({ parent: head.revision, manifest: null }) });
    await committed.body?.cancel();
    if (committed.ok) return "removed";
    if (committed.status !== 409) throw new Error(`folder ${folderId}: removal answered ${committed.status}`);
  }
  throw new Error(`folder ${folderId} kept changing while it was being removed`);
}

const said = (error: unknown) => (error instanceof Error ? error.message : String(error)).replace(/Bearer [^ ]+|https?:\/\/[^ ]+/gi, "[remote]").slice(0, 300);

export function createDogRetirement(deps: DogRetirementDeps) {
  const log = deps.log ?? ((line: string) => console.log(line));
  const now = deps.now ?? Date.now;
  const running = new Map<string, Promise<boolean>>();

  const mark = (botId: string, step: RetirementStep) => changeRetiredDog(deps.file, botId, (entry) => entry && { ...entry, steps: { ...entry.steps, [step]: now() } });

  const finishOnce = async (botId: string): Promise<boolean> => {
    let entry = readRetiredDogs(deps.file)[botId];
    if (!entry || entry.done) return true;
    try {
      if (!entry.steps?.folders && deps.storage) {
        const guests = [...await deps.computerIds(botId), deps.boxGuestId(botId)];
        const outcomes: string[] = [];
        for (const folderId of entry.folders) {
          await revokeFolderGuests(deps.storage, botId, folderId, guests);
          outcomes.push(`${folderId} ${await retireStoredFolder(deps.storage, botId, folderId)}`);
        }
        log(`dog retirement: ${botId.slice(0, 8)} folders removed in storage, no computer opened (${outcomes.join(", ")})`);
        entry = mark(botId, "folders")!;
      }
      if (entry.box && !entry.steps?.box) {
        await deps.clearBox(botId, entry.folders);
        deps.leaveBox(botId);
        log(`dog retirement: ${botId.slice(0, 8)} left the box, its folders there removed`);
        entry = mark(botId, "box")!;
      }
      if (!entry.steps?.computer) {
        const removed = await deps.removeComputers(botId);
        if (removed.length) log(`dog retirement: ${botId.slice(0, 8)} computer ${removed.join(", ")} deleted`);
        entry = mark(botId, "computer")!;
      }
      changeRetiredDog(deps.file, botId, (current) => current && { ...current, done: now(), problem: undefined });
      return true;
    } catch (error) {
      const problem = said(error);
      changeRetiredDog(deps.file, botId, (current) => current && { ...current, tries: (current.tries ?? 0) + 1, problem });
      log(`dog retirement: ${botId.slice(0, 8)} not finished yet, tried again within ${Math.round(RETIREMENT_RETRY_MS / 60_000)} min: ${problem}`);
      return false;
    }
  };

  const finish = (botId: string): Promise<boolean> => {
    const current = running.get(botId);
    if (current) return current;
    const work = finishOnce(botId).finally(() => running.delete(botId));
    running.set(botId, work);
    return work;
  };

  return {
    claim(dog: DogToRetire): DogRetirement {
      return changeRetiredDog(deps.file, dog.id, (current) => current && !current.done ? current : {
        folders: dogFolderIds(dog), box: deps.onBox(dog.id), claimedAt: now(),
      })!;
    },
    release(botId: string): void {
      if (!deps.dogExists(botId)) return;
      changeRetiredDog(deps.file, botId, (current) => current?.done ? current : undefined);
    },
    finish,
    leftover(botId: string, threadIds: readonly string[] = []): DogRetirement | null {
      if (deps.dogExists(botId)) return null;
      return changeRetiredDog(deps.file, botId, (current) => current && !current.done ? current : {
        folders: [...new Set([...(current?.folders ?? []), ...dogFolderIds({ id: botId, threadIds })])], box: Boolean(current?.box) || deps.onBox(botId), claimedAt: now(),
      })!;
    },
    async resume(): Promise<{ finished: number; waiting: number; released: number }> {
      let finished = 0, waiting = 0, released = 0;
      const known = readRetiredDogs(deps.file);
      for (const botId of deps.boxDogs?.() ?? []) {
        if (deps.dogExists(botId) || (known[botId] && !known[botId]!.done)) continue;
        if (known[botId]?.done && !deps.onBox(botId)) continue;
        this.leftover(botId);
        log(`dog retirement: ${botId.slice(0, 8)} was on the box but no longer exists; clearing what it left there`);
      }
      for (const [botId, entry] of Object.entries(readRetiredDogs(deps.file))) {
        if (entry.done) continue;
        if (deps.dogExists(botId)) {
          changeRetiredDog(deps.file, botId, () => undefined);
          released += 1;
          log(`dog retirement: ${botId.slice(0, 8)} still exists, so its unfinished delete was dropped and the dog kept`);
          continue;
        }
        if (await finish(botId)) finished += 1; else waiting += 1;
      }
      return { finished, waiting, released };
    },
    start(everyMs = RETIREMENT_RETRY_MS): () => void {
      const tick = () => { void this.resume().catch((error: unknown) => log(`dog retirement: resume failed: ${said(error)}`)); };
      tick();
      const timer = setInterval(tick, everyMs);
      timer.unref?.();
      return () => clearInterval(timer);
    },
  };
}

export type DogRetirementService = ReturnType<typeof createDogRetirement>;
