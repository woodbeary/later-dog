import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { folderStillChanging } from "./folder-still-changing.ts";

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

  it("is not any other folder failure", () => {
    for (const words of ["Working folder checkout did not complete", "Working folder head disappeared", "Missing working folder head", "fetch failed", "The assigned working folder is deleted or was never published in durable storage: /work"]) {
      expect(folderStillChanging(new Error(words)), words).toBe(false);
    }
    expect(folderStillChanging("Working folder changed while a checkpoint was being prepared")).toBe(false);
  });
});
