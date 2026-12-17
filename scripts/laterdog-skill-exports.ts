import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

export const canonical = "skills/laterdog";
export const targets = [".agents/skills", ".cursor/skills", ".claude/skills"];

const toolsLine = (target: string) =>
  target.startsWith(".cursor")
    ? "Use the later.dog MCP server. Tool prefixes depend on the client; discover tools by their names below."
    : "Use the later.dog MCP server. Discover tools by the names below; client-specific prefixes may vary.";

export const exportedSkill = (target: string, skill: string) => skill.replace("{{TOOLS}}", toolsLine(target));

export const canonicalSkills = async () => {
  const entries = await readdir(canonical, { withFileTypes: true });
  return Promise.all(
    entries
      .filter((entry) => entry.isDirectory())
      .map(async (entry) => ({ name: entry.name, skill: await readFile(join(canonical, entry.name, "SKILL.md"), "utf8") })),
  );
};
