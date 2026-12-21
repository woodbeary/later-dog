import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";

export const PACK_EXCLUDES = [
  "--exclude=home/.cache/laterdog-apt",
  "--exclude=home/.cache/laterdog-apt.lock",
  "--exclude=Cache",
  "--exclude=Code Cache",
  "--exclude=GPUCache",
  "--exclude=GrShaderCache",
  "--exclude=ShaderCache",
  "--exclude=Singleton*",
  "--exclude=*.tmp",
  "--exclude=.Xauthority",
  "--exclude=home/.npm/_cacache",
  "--exclude=home/.npm/_logs",
  "--exclude=home/.npm/_npx",
  "--exclude=home/.local/share/pnpm/store",
  "--exclude=home/.pnpm-store",
  "--exclude=home/.pnpm-state",
  "--exclude=home/.cargo/registry/cache",
  "--exclude=home/.cargo/registry/src",
  "--exclude=home/.cargo/git/checkouts",
  "--exclude=home/.rustup/downloads",
  "--exclude=home/.rustup/tmp",
  "--exclude=home/.cache/pip",
  "--exclude=home/.cache/uv",
  "--exclude=home/.cache/yarn",
  "--exclude=home/.cache/go-build",
  "--exclude=home/.cache/node",
  "--exclude=home/.cache/ms-playwright-temp",
  "--exclude=home/.cache/bazel",
  "--exclude=home/.cache/turbo",
  "--exclude=home/.cache/typescript",
  "--exclude=home/.cache/wrangler",
  "--exclude=home/.cache/esbuild",
  "--exclude=home/.cache/swc",
  "--exclude=home/.cache/chromium",
  "--exclude=home/.cache/fontconfig",
  "--exclude=home/.cache/mesa_shader_cache",
  "--exclude=home/.wrangler/tmp",
  "--exclude=.wrangler/tmp",
  "--exclude=.next/cache",
  "--exclude=.turbo/cache",
  "--exclude=node_modules/.cache",
  "--exclude=DawnGraphiteCache",
  "--exclude=DawnWebGPUCache",
  "--exclude=Service Worker/CacheStorage",
  "--exclude=Service Worker/ScriptCache",
  "--exclude=Crashpad",
];
export const PACK_LIMIT_MS = 300_000;
const FILES_CHANGED_WHILE_READ = 1;
const KEPT_WARNINGS = 2000;
const SUMMARY_LINE = /Exiting with failure status/;

export async function fileSha256(file) {
  const hash = createHash("sha256");
  await pipeline(createReadStream(file), hash);
  return hash.digest("hex");
}

export function runTar(command, args, limitMs) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: ["ignore", "ignore", "pipe"] });
    let warnings = "";
    let stopped = false;
    const limit = setTimeout(() => { stopped = true; child.kill("SIGKILL"); }, limitMs);
    child.stderr.on("data", (chunk) => { warnings = `${warnings}${chunk}`.slice(-KEPT_WARNINGS); });
    child.on("error", (error) => { clearTimeout(limit); resolve({ code: null, stopped, warnings: `${warnings}\n${error.message}` }); });
    child.on("close", (code) => { clearTimeout(limit); resolve({ code, stopped, warnings }); });
  });
}

export function packVerdict(ran, limitMs = PACK_LIMIT_MS) {
  if (ran.code === 0) return { packed: true, changed: false };
  if (ran.code === FILES_CHANGED_WHILE_READ && !ran.stopped) return { packed: true, changed: true };
  const said = ran.warnings.split("\n").map((line) => line.trim()).filter((line) => line && !SUMMARY_LINE.test(line)).at(-1) ?? "";
  const how = ran.stopped ? `tar was stopped after ${Math.round(limitMs / 1000)} s` : ran.code === null ? "tar could not run" : `tar exit ${ran.code}`;
  return { packed: false, reason: said ? `${how}: ${said.slice(-100)}` : how };
}

export async function packHome(profiles, dog, tmp, { command = "tar", limitMs = PACK_LIMIT_MS } = {}) {
  if (!existsSync(join(profiles, dog))) return { missing: true };
  const file = join(tmp, `box-pack-${dog}-${Date.now()}.tgz`);
  const verdict = packVerdict(await runTar(command, ["-czf", file, ...PACK_EXCLUDES, "-C", profiles, dog], limitMs), limitMs);
  if (!verdict.packed) {
    rmSync(file, { force: true });
    return { failed: verdict.reason };
  }
  try {
    return { file, bytes: statSync(file).size, sha256: await fileSha256(file), changed: verdict.changed };
  } catch (error) {
    rmSync(file, { force: true });
    return { failed: `the packed copy could not be read: ${error instanceof Error ? error.message : String(error)}` };
  }
}
