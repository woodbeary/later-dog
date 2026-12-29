import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { COUNTED_PROFILE, DOG_KINDS, ENGINES, RECORD_BASELINE, measure, promptGrowth, readBaseline } from "./measure-dog-prompt.ts";

const NOT_COUNTED = ["mcp", "mentions", "routine-execution", "skill-instructions", "swarm-held", "webhook"];
const SHARED_PARTS = ["guidanceParts", "profileParts"];
const source = (path: string) => readFileSync(join(import.meta.dirname, "..", path), "utf8");

describe("what every dog is told does not grow unnoticed", () => {
  it("is no longer for any kind of dog on either engine than the recorded baseline", async () => {
    const baseline = readBaseline();
    const current = await measure();
    expect(Object.keys(baseline).sort()).toEqual(ENGINES.flatMap((engine) => DOG_KINDS.map((kind) => `${kind}/${engine}`)).sort());
    const grown = promptGrowth(current, baseline).map((growth) => `${growth.key} ${growth.part}: ${growth.before} -> ${growth.now}`);
    expect(grown, `The prompt grew. Cut it, or record the new sizes in the same change with: ${RECORD_BASELINE}`).toEqual([]);
  });

  it("counts the same bytes from a different scratch folder and time zone", async () => {
    const first = await measure();
    const was = { TMPDIR: process.env.TMPDIR, TZ: process.env.TZ };
    const deeper = mkdtempSync(join(tmpdir(), "a-much-longer-scratch-folder-name-"));
    try {
      process.env.TMPDIR = deeper;
      process.env.TZ = "Asia/Tokyo";
      expect(await measure()).toEqual(first);
      expect(process.env.TZ).toBe("Asia/Tokyo");
    } finally {
      for (const [name, value] of Object.entries(was)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      rmSync(deeper, { recursive: true, force: true });
    }
  });

  it("counts what a dog with a cloud computer is sent when nobody switched anything off", async () => {
    const dump = mkdtempSync(join(tmpdir(), "laterdog-prompt-dump-"));
    try {
      await measure(dump);
      const { PAGE_FIRST_PROMPT } = await import("../server/laterdog/page-tools.ts");
      const { SETTLED_INPUTS_PROMPT } = await import("../server/system-prompt.ts");
      for (const dog of ENGINES.flatMap((engine) => ["main", "helpers", "group"].map((kind) => `${kind}-${engine}`))) {
        const told = readFileSync(join(dump, `${dog}.stable.txt`), "utf8") + readFileSync(join(dump, `${dog}.first-note.txt`), "utf8");
        expect(told, dog).toContain(PAGE_FIRST_PROMPT.trim());
        expect(told, dog).toContain(SETTLED_INPUTS_PROMPT.trim());
      }
    } finally {
      rmSync(dump, { recursive: true, force: true });
    }
  });

  it("counts the rules a person asks every dog to check first", async () => {
    const dump = mkdtempSync(join(tmpdir(), "laterdog-prompt-dump-"));
    try {
      await measure(dump);
      const { askFirstSystemPrompt } = await import("../server/system-prompt.ts");
      const rules = askFirstSystemPrompt(COUNTED_PROFILE.askFirst).trim();
      expect(rules).toContain(COUNTED_PROFILE.askFirst[0]);
      for (const dog of ENGINES.flatMap((engine) => DOG_KINDS.map((kind) => `${kind}-${engine}`))) {
        expect(readFileSync(join(dump, `${dog}.stable.txt`), "utf8"), dog).toContain(rules);
      }
    } finally {
      rmSync(dump, { recursive: true, force: true });
    }
  });

  it("counts every section the server can put in a prompt, or names it as left out", async () => {
    const builders = [...source("server/index.ts").matchAll(/buildSystemPrompt\([^\n]*\[\n([\s\S]*?)\n\s*\], cfg\.profile\?\.name\);/g)].map((match) => match[1]!);
    expect(builders).toHaveLength(source("server/index.ts").split("buildSystemPrompt(").length - 1);
    const spreads = builders.flatMap((body) => [...body.matchAll(/^\s*\.\.\.(\w+)/gm)].map((match) => match[1]!));
    expect([...new Set(spreads)].sort()).toEqual(SHARED_PARTS);
    const { profileParts } = await import("../server/system-prompt.ts");
    const served = new Set([
      ...builders.flatMap((body) => [...body.matchAll(/\bid: "([^"]+)"/g)].map((match) => match[1]!)),
      ...profileParts(COUNTED_PROFILE).map((part) => part.id),
    ]);
    const dump = mkdtempSync(join(tmpdir(), "laterdog-prompt-dump-"));
    try {
      await measure(dump);
      const counted = new Set(ENGINES.flatMap((engine) => DOG_KINDS.flatMap((kind) =>
        (JSON.parse(readFileSync(join(dump, `${kind}-${engine}.sections.json`), "utf8")) as Array<{ id: string }>).map((section) => section.id))));
      expect([...served].filter((id) => !counted.has(id)).sort(), "Add the new section to scripts/measure-dog-prompt.ts, or name it here as left out").toEqual(NOT_COUNTED);
    } finally {
      rmSync(dump, { recursive: true, force: true });
    }
  });

  it("names each part that grew, and a dog the baseline does not know", () => {
    const size = { stableBytes: 100, volatileBytes: 40, firstNoteBytes: 50, stableTokens: 25, volatileTokens: 13, totalTokens: 38 };
    expect(promptGrowth({ a: size, b: size }, { a: size, b: size })).toEqual([]);
    expect(promptGrowth({ a: { ...size, stableBytes: 101 }, b: { ...size, firstNoteBytes: 49 } }, { a: size, b: size }))
      .toEqual([{ key: "a", part: "stableBytes", before: 100, now: 101 }]);
    expect(promptGrowth({ c: size }, {}).map((growth) => growth.part)).toEqual(["stableBytes", "firstNoteBytes"]);
  });
});
