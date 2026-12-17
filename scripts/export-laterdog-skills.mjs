import { mkdir, writeFile, cp } from 'node:fs/promises';
import { join } from 'node:path';
import { canonical, canonicalSkills, exportedSkill, targets } from './laterdog-skill-exports.ts';
for (const { name, skill } of await canonicalSkills()) {
  for (const target of targets) {
    const directory = join(target, name);
    await mkdir(directory, { recursive: true });
    await writeFile(join(directory, 'SKILL.md'), exportedSkill(target, skill));
    try { await cp(join(canonical, name, 'features'), join(directory, 'features'), { recursive: true }); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}
console.log('Exported canonical later.dog skills for Codex-compatible agents, Cursor and Claude Code.');
