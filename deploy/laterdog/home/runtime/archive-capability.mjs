import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export const ARCHIVE_CAPABILITY = 4;

export const MESSAGES_LATER_CAPABILITY = 1;

export const MESSAGES_REBUILD_CAPABILITY = 1;

export const WORK_FOLDER_PROGRAMS = ["laterdog/engine-folder-cli.js", "work-folder-mount-service.js", "laterdog/engine-relay.js"];

export async function archiveCompatible(launcher, { workFolders = false } = {}) {
  try {
    const directory = dirname(launcher);
    const manifest = JSON.parse(await readFile(join(directory, "cloud-home-capabilities.json"), "utf8"));
    const hash = createHash("sha256").update(await readFile(join(directory, "index.js"))).digest("hex");
    const launcherHash = createHash("sha256").update(await readFile(launcher)).digest("hex");
    if (workFolders) {
      if (manifest.workFolders !== 1) return false;
      for (const name of WORK_FOLDER_PROGRAMS) {
        const actual = createHash("sha256").update(await readFile(join(directory, name))).digest("hex");
        if (manifest.workFolderHashes?.[name] !== actual) return false;
      }
    }
    return manifest.logArchive === ARCHIVE_CAPABILITY && manifest.indexSha256 === hash && manifest.launcherSha256 === launcherHash;
  } catch { return false; }
}

export async function takesMessagesLater(launcher) {
  try {
    const manifest = JSON.parse(await readFile(join(dirname(launcher), "cloud-home-capabilities.json"), "utf8"));
    return manifest.messagesLater === MESSAGES_LATER_CAPABILITY;
  } catch { return false; }
}

export async function rebuildsMessages(launcher) {
  try {
    const manifest = JSON.parse(await readFile(join(dirname(launcher), "cloud-home-capabilities.json"), "utf8"));
    return manifest.messagesLater === MESSAGES_LATER_CAPABILITY && manifest.messagesRebuild === MESSAGES_REBUILD_CAPABILITY;
  } catch { return false; }
}
