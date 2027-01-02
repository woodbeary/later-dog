import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { folderBusyOrTimedOut, folderStillChanging, folderSyncTransient } from "./folder-still-changing.ts";
import { BUSY_PREFIX, FOLDER_TIMEOUT_PREFIX } from "./folder-lock-holder.ts";

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const SAID = /"((?:Working|Shared)[^"\n]*changed (?:while|during)[^"\n]*)"/g;
const wordsIn = (file: string) => [...readFileSync(file, "utf8").matchAll(SAID)].map((found) => found[1]!.replace(/\{[^}]*\}/g, "src/app.ts"));

const rustDir = here("../../deploy/laterdog/work-folder-tool/src/");
const toolWords = [
  ...wordsIn(here("./engine-folder-sync.ts")),
  ...wordsIn(here("./engine-folder-files.ts")),
  ...readdirSync(rustDir).filter((name) => name.endsWith(".rs")).flatMap((name) => wordsIn(`${rustDir}${name}`)),
];

describe("a working folder that changes while it is saved or checked out", () => {
  it("is known by every wording either folder tool uses for it", () => {
    expect(toolWords.length).toBeGreaterThan(8);
    expect(toolWords).toContain("Working folder changed while the durable checkout was arriving. Its current contents are retained.");
    expect(toolWords.filter((words) => !folderStillChanging(new Error(`${words}\nWorking folder checkout did not complete`)))).toEqual([]);
  });

  it("also recognizes mid-scan vanished files, pre-read changes, shortened files, and concurrent publishes", () => {
    for (const words of [
      "Working file changed before it could be read",
      "Working file shortened while reading",
      "Working file changed before its checkpoint: node_modules/.tmp-1",
      "The durable working folder changed concurrently. Both copies were preserved.",
      "ENOENT: no such file or directory, lstat '/data/work/node_modules/.tmp-1'",
      "ENOENT: no such file or directory, open '/data/work/node_modules/.tmp-2'",
      "ENOENT: no such file or directory, scandir '/data/work/node_modules/.pnpm-tmp'",
      "ENOTDIR: not a directory, scandir '/data/work/node_modules/pkg'",
      "EBUSY: resource busy or locked, open '/data/work/lockfile'",
      "ETXTBSY: text file is busy, open '/data/work/bin/tool'",
    ]) {
      expect(folderStillChanging(new Error(words)), words).toBe(true);
      expect(folderSyncTransient(new Error(words)), words).toBe(true);
    }
  });

  it("recognizes busy locks and bounded sync timeouts as transient without confusing them for file-change errors", () => {
    const busy = new Error(`${BUSY_PREFIX}/data/work; held by helper-native since 4:45 AM UTC (pid 233, locked, 4 min)`);
    const timedOut = new Error(`${FOLDER_TIMEOUT_PREFIX} after 300 s`);
    expect(folderStillChanging(busy)).toBe(false);
    expect(folderStillChanging(timedOut)).toBe(false);
    expect(folderBusyOrTimedOut(busy)).toBe(true);
    expect(folderBusyOrTimedOut(timedOut)).toBe(true);
    expect(folderSyncTransient(busy)).toBe(true);
    expect(folderSyncTransient(timedOut)).toBe(true);
  });

  it("is not any other folder failure", () => {
    for (const words of ["Working folder checkout did not complete", "Working folder head disappeared", "Missing working folder head", "fetch failed", "The assigned working folder is deleted or was never published in durable storage: /work"]) {
      expect(folderStillChanging(new Error(words)), words).toBe(false);
      expect(folderSyncTransient(new Error(words)), words).toBe(false);
    }
    expect(folderStillChanging("Working folder changed while a checkpoint was being prepared")).toBe(false);
  });
});
