import { chmod, chown, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

export const INCLUDED_SERVICES = ["decisions", "voice", "ai"];
const INCLUDED_KEY = /^ldt_[A-Za-z0-9_-]{43}$/;

const readText = (path) => readFile(path, "utf8").catch(() => null);

export async function seedIncluded(laterdogHome, { key, api }, owner) {
  if (!key || !api || !INCLUDED_KEY.test(key)) return "skipped";
  const keyFile = join(laterdogHome, "computers-trial-key");
  const stateFile = join(laterdogHome, "computers-trial.json");
  const state = `${JSON.stringify({ api, confirmed: true, included: INCLUDED_SERVICES })}\n`;
  const heldKey = await readText(keyFile);
  const heldState = await readText(stateFile);
  if (heldKey?.trim() === key && heldState === state) return "kept";
  await mkdir(laterdogHome, { recursive: true, mode: 0o700 });
  await writeFile(keyFile, `${key}\n`, { mode: 0o600 });
  await writeFile(stateFile, state, { mode: 0o600 });
  for (const path of [keyFile, stateFile]) await chmod(path, 0o600);
  if (owner) {
    for (const path of [laterdogHome, keyFile, stateFile]) await chown(path, owner.uid, owner.gid);
  }
  return heldKey === null ? "seeded" : "replaced";
}
