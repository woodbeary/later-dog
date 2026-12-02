import { mkdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { MOUNTED_FOLDER_ANSWER_MS, MountedFolderStalled, type FolderWait, type createMountedFolderGate } from "./mounted-folder-gate.ts";

type Gate = Pick<ReturnType<typeof createMountedFolderGate>, "wait">;

export interface TurnFolders {
  workspace: string;
  task?: string;
  seed?: { name: string; text: string };
  budgetMs: number;
  gate: Gate;
  active: boolean;
  onWait?: (wait: FolderWait) => void;
  makeDir?: (path: string) => Promise<unknown>;
  writeNew?: (path: string, text: string) => Promise<unknown>;
  exists?: (path: string) => Promise<boolean>;
  seedDirect?: () => Promise<boolean>;
  dogFolderReady?: () => void;
  report?: (steps: string) => void;
  noticeMs?: number;
  retryMs?: number;
  now?: () => number;
}

const STILL_OPENING = new Set(["ETIMEDOUT", "EAGAIN", "EBUSY"]);

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function writeNew(path: string, text: string): Promise<void> {
  try { await writeFile(path, text, { flag: "wx", mode: 0o600 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
}

export async function prepareTurnFolders(input: TurnFolders): Promise<void> {
  if (!input.active) return;
  const now = input.now ?? Date.now;
  const began = now();
  const deadline = began + input.budgetMs;
  const retryMs = input.retryMs ?? 3_000;
  const make = input.makeDir ?? ((path: string) => mkdir(path, { recursive: true, mode: 0o700 }));
  let announced = false;
  const notice = setTimeout(() => { announced = true; input.onWait?.({ waiting: true }); }, input.noticeMs ?? MOUNTED_FOLDER_ANSWER_MS);
  const within = async (path: string, work: () => Promise<unknown>) => {
    for (;;) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), Math.max(0, deadline - now())); });
      try {
        const done = await Promise.race([work().then(() => true as const), late]);
        if (!done) throw new MountedFolderStalled(path);
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (error instanceof MountedFolderStalled || !STILL_OPENING.has(code ?? "") || deadline - now() <= retryMs) throw error;
        await new Promise((resolve) => setTimeout(resolve, retryMs));
      } finally {
        clearTimeout(timer);
      }
    }
  };
  let opened = false;
  try {
    const steps: string[] = [];
    let last = now();
    const step = (label: string) => { const at = now(); steps.push(`${label} ${((at - last) / 1000).toFixed(1)} s`); last = at; };
    await input.gate.wait(input.workspace, Math.max(0, deadline - now()));
    step("answer");
    const present = input.exists ?? exists;
    const look = (path: string) => {
      let found = false;
      return within(path, async () => { found = await present(path); }).then(() => found);
    };
    const task = input.task;
    const chatFolder = (task ? look(task).then((found) => found ? undefined : within(task, () => make(task))) : Promise.resolve()).then(() => null, (error: unknown) => error);
    const memory = join(input.workspace, "memory");
    const seedPath = input.seed ? join(input.workspace, input.seed.name) : undefined;
    const missing = !(await look(memory)) || (seedPath !== undefined && !(await look(seedPath)));
    step("look");
    let seeded = false;
    if (missing && input.seedDirect) {
      if (!(await look(input.workspace))) await within(input.workspace, () => make(input.workspace));
      seeded = await input.seedDirect().catch(() => false);
      step(seeded ? "seeded in storage" : "seed refused");
    }
    if (missing && !seeded) {
      await within(input.workspace, () => make(memory));
      if (input.seed) {
        const seed = input.seed;
        await within(input.workspace, () => (input.writeNew ?? writeNew)(seedPath!, seed.text));
      }
      step("written through the folder");
    }
    input.dogFolderReady?.();
    const failed = await chatFolder;
    if (failed) throw failed;
    step("chat folder");
    input.report?.(steps.join(", "));
    opened = true;
  } finally {
    clearTimeout(notice);
    if (announced) input.onWait?.({ waiting: false, opened, waitedMs: Math.max(0, now() - began) });
  }
}
