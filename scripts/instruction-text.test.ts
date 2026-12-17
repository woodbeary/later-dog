import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { canonical, canonicalSkills, exportedSkill, targets } from "./laterdog-skill-exports.ts";

const alwaysLoadedCeilingBytes = 2_700;

const tracked = (...paths: string[]) => execFileSync("git", ["ls-files", "--", ...paths], { encoding: "utf8" }).split("\n").filter(Boolean);
const isAlwaysLoaded = (file: string) => /(^|\/)(AGENTS|CLAUDE)\.md$/.test(file);
const isDated = (file: string) => /20\d\d-\d\d-\d\d[^/]*\.md$/.test(file);
const relativeLink = /\]\(([^)\s#]+)(?:#[^)]*)?\)/g;
const differs = (exported: string, expected: string) => !existsSync(exported) || readFileSync(exported, "utf8") !== expected;

describe("the text every agent is made to read stays small", () => {
  it("keeps the instruction files under their ceiling", () => {
    const bytes = tracked().filter(isAlwaysLoaded).reduce((sum, file) => sum + statSync(file).size, 0);
    expect(
      bytes,
      "A rule a check can enforce belongs in a test, and a rule for one machine belongs in that person's own instruction file. Lower the ceiling when these files shrink.",
    ).toBeLessThanOrEqual(alwaysLoadedCeilingBytes);
  });

  it("keeps dated handoffs, plans and run records out of docs", () => {
    expect(tracked("docs").filter(isDated), "A dated handoff, plan or run record is history and belongs in its pull request.").toEqual([]);
  });
});

describe("exported skills match the canonical ones", () => {
  it("has every export equal to what pnpm laterdog:skills writes", async () => {
    const drifted: string[] = [];
    for (const { name, skill } of await canonicalSkills()) {
      const features = join(canonical, name, "features");
      const featureFiles = existsSync(features) ? readdirSync(features) : [];
      for (const target of targets) {
        const exported = join(target, name, "SKILL.md");
        if (differs(exported, exportedSkill(target, skill))) drifted.push(exported);
        for (const feature of featureFiles) {
          const copy = join(target, name, "features", feature);
          if (differs(copy, readFileSync(join(features, feature), "utf8"))) drifted.push(copy);
        }
      }
    }
    expect(drifted, "Edit skills/laterdog and run pnpm laterdog:skills. Exports are never edited by hand.").toEqual([]);
  });
});

describe("docs point only at files that exist", () => {
  it("has every relative link in tracked markdown resolve", () => {
    const broken = tracked("*.md")
      .filter((file) => !file.startsWith("third_party/"))
      .flatMap((file) =>
        [...readFileSync(file, "utf8").matchAll(relativeLink)]
          .map((match) => match[1])
          .filter((target) => !/^[a-z]+:/i.test(target) && !target.startsWith("/"))
          .filter((target) => !existsSync(join(dirname(file), target)))
          .map((target) => `${file} -> ${target}`),
      );
    expect(broken, "Fix or remove the link in the same change that moves or deletes its target.").toEqual([]);
  });
});
