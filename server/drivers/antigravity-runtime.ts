import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  statfs,
  writeFile,
} from "node:fs/promises";
import { constants } from "node:fs";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { createGunzip } from "node:zlib";

import { DATA_DIR } from "../config.ts";
import { augmentedPath } from "../env-path.ts";
import { homeSpace, type HomeSpace } from "../laterdog/disk-budget.ts";
import { readHomeProcesses } from "../laterdog/home-processes.ts";
import { sizeWords, workSpaceLeft } from "../laterdog/space-checks.ts";
import { noteSpaceRefusal } from "../laterdog/space-events.ts";
import {
  resolveAntigravityReleaseAsset,
  type AntigravityReleaseAsset,
} from "./antigravity-release.ts";

const FREE_SPACE_MARGIN = 256 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 45 * 60_000;
const STAGING_PREFIX = ".install-";
const ALLOWED_DOWNLOAD_HOSTS = new Set(["storage.googleapis.com", "dl.google.com"]);
const TAR_BLOCK_BYTES = 512;

export function transientWindowsFileError(error: unknown): boolean {
  const code = typeof error === "object" && error !== null ? Reflect.get(error, "code") : undefined;
  return code === "EPERM" || code === "EBUSY" || code === "EACCES" || code === "ENOTEMPTY";
}

export interface RetryOptions {
  attempts?: number;
  delayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

const wait = (ms: number) => new Promise<void>((resolveWait) => setTimeout(resolveWait, ms));

export async function retryOnWindowsFileLock<T>(step: () => Promise<T>, options: RetryOptions = {}): Promise<T> {
  const attempts = options.attempts ?? 8;
  const sleep = options.sleep ?? wait;
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await step();
    } catch (error) {
      if (attempt >= attempts || !transientWindowsFileError(error)) throw error;
      await sleep(Math.min(2_000, (options.delayMs ?? 250) * 2 ** (attempt - 1)));
    }
  }
}

const INSTALL_RECORD = ".install-complete.json";

export interface AntigravityRuntime {
  executablePath: string;
  source: "managed" | "override" | "path";
  version: string | null;
}

export class AntigravitySetupError extends Error {
  readonly status = 409;

  constructor(message: string) {
    super(message);
    this.name = "AntigravitySetupError";
  }
}

interface InstallRecord {
  sha256: string;
  version: string;
  executable: { name: string; bytes: number };
}

export interface AntigravityInstallOptions {
  baseDir?: string;
  asset?: AntigravityReleaseAsset | null;
  fetchImpl?: typeof fetch;
  validate?: (runtime: AntigravityRuntime, expectedVersion: string) => Promise<void>;
  space?: () => HomeSpace | null;
  inUse?: (path: string) => boolean;
}

const onCloudHome = () => process.env.LATERDOG_CLOUD_ROLE === "home";

function cloudHomeSpace(): HomeSpace | null {
  return onCloudHome() ? homeSpace() : null;
}

export function versionInUse(path: string): boolean {
  const inside = `${path}/`;
  return readHomeProcesses().some((proc) => proc.argv.includes(inside) || proc.cwd === path || proc.cwd.startsWith(inside));
}

const everyVersionKept = () => true;

async function removeOtherVersions(versions: string, keep: string, inUse: (path: string) => boolean): Promise<string[]> {
  let names: string[] = [];
  try { names = await readdir(versions); } catch { return []; }
  const removed: string[] = [];
  for (const name of names) {
    if (name === keep || name.startsWith(STAGING_PREFIX)) continue;
    const path = join(versions, name);
    if (inUse(path)) continue;
    try {
      await retryOnWindowsFileLock(() => rm(path, { recursive: true, force: true }));
      removed.push(name);
    } catch (error) {
      console.warn(`antigravity: could not remove the older runtime ${path} (${error instanceof Error ? error.message : String(error)})`);
    }
  }
  return removed;
}

function requiredInstallBytes(asset: Pick<AntigravityReleaseAsset, "archiveBytes" | "executable"> & { format?: AntigravityReleaseAsset["format"] }): number {
  return asset.format === "binary" ? asset.executable.bytes : asset.archiveBytes + asset.executable.bytes;
}

export function antigravityRoomRefusal(
  space: HomeSpace | null,
  asset: Pick<AntigravityReleaseAsset, "archiveBytes" | "executable"> & { format?: AntigravityReleaseAsset["format"] },
): string | null {
  const required = requiredInstallBytes(asset);
  if (!space) return null;
  if (space.level === "full") return "The home's disk is full, so Antigravity can't be installed now. Free space in Storage, or run Antigravity on a cloud computer.";
  if (required <= space.allowanceLeft) return null;
  return `Antigravity needs ${sizeWords(required)} of the home's work space to install and ${workSpaceLeft(space)} is left. Free space in Storage, or run Antigravity on a cloud computer.`;
}

const installs = new Map<string, Promise<AntigravityRuntime>>();
let savedToolsBack: (() => Promise<unknown>) | null = null;

export function waitForSavedTools(next: (() => Promise<unknown>) | null): void {
  savedToolsBack = next;
}

async function savedTools(): Promise<void> {
  if (!savedToolsBack) return;
  try {
    await savedToolsBack();
  } catch (error) {
    console.warn(`antigravity: the saved runtime did not come back first (${error instanceof Error ? error.message : String(error)})`);
  }
}

function runtimeRoot(baseDir = DATA_DIR): string {
  return join(baseDir, "tools", "antigravity-acp", `${process.platform}-${process.arch}`);
}

function pathBinaryNames(platform: NodeJS.Platform = process.platform): string[] {
  return platform === "win32"
    ? ["antigravity.exe", "agy.exe", "cli_windows_x64.exe", "cli_windows_arm64.exe"]
    : ["antigravity", "agy"];
}

async function executableFile(path: string, bytes?: number): Promise<boolean> {
  try {
    const info = await stat(path);
    if (!info.isFile() || (bytes !== undefined && info.size !== bytes)) return false;
    if (process.platform !== "win32") await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function completedRelease(directory: string, asset: AntigravityReleaseAsset): Promise<AntigravityRuntime | null> {
  try {
    const record = JSON.parse(await readFile(join(directory, INSTALL_RECORD), "utf8")) as InstallRecord;
    if (
      record.sha256 !== asset.sha256 ||
      record.version !== asset.version ||
      record.executable.name !== asset.executable.name ||
      record.executable.bytes !== asset.executable.bytes
    ) return null;
    const executablePath = join(directory, asset.executable.name);
    if (!(await executableFile(executablePath, asset.executable.bytes))) return null;
    return { executablePath, source: "managed", version: asset.version };
  } catch {
    return null;
  }
}

function pathCandidates(binary: string, env: NodeJS.ProcessEnv): string[] {
  if (isAbsolute(binary) || binary.includes("/") || binary.includes("\\")) return [resolve(binary)];
  const pathValue = process.platform === "win32"
    ? Object.entries(env).findLast(([key]) => key.toUpperCase() === "PATH")?.[1]
    : env.PATH;
  return (pathValue ?? augmentedPath())
    .split(delimiter)
    .map((part) => part.trim().replace(/^"|"$/gu, ""))
    .filter(Boolean)
    .map((part) => resolve(part, binary));
}

async function externalRuntime(candidate: string, source: "override" | "path"): Promise<AntigravityRuntime | null> {
  const executablePath = resolve(candidate);
  if (!(await executableFile(executablePath))) return null;
  return { executablePath, source, version: null };
}

export async function resolveAntigravityRuntime(
  binaryPath?: string,
  env: NodeJS.ProcessEnv = process.env,
  baseDir = DATA_DIR,
): Promise<AntigravityRuntime> {
  const override = binaryPath?.trim();
  const defaultOrLegacyAgy = override !== undefined && /(?:^|[\\/])agy(?:\.(?:cmd|bat|exe|ps1))?$/iu.test(override);
  if (override && override !== "agy") {
    for (const candidate of pathCandidates(override, env)) {
      const found = await externalRuntime(candidate, "override");
      if (found) return found;
    }
    if (!defaultOrLegacyAgy) {
      throw new AntigravitySetupError(
        "The custom Antigravity executable is missing.",
      );
    }
  }

  const asset = resolveAntigravityReleaseAsset();
  if (asset) {
    await savedTools();
    const managed = await completedRelease(join(runtimeRoot(baseDir), "versions", asset.sha256), asset);
    if (managed) return managed;
  }
  for (const name of pathBinaryNames()) {
    for (const candidate of pathCandidates(name, env)) {
      const found = await externalRuntime(candidate, "path");
      if (found) return found;
    }
  }
  if (!asset) {
    throw new AntigravitySetupError(
      `Google does not publish an Antigravity runtime for ${process.platform}-${process.arch}. Set a custom executable path.`,
    );
  }
  throw new AntigravitySetupError(defaultOrLegacyAgy && override !== "agy"
    ? "Antigravity now uses Google's official runtime. Choose Install official Antigravity, then Sign in with Google."
    : "Antigravity is not installed. Install the official Google runtime to continue.");
}

function isZeroBlock(block: Buffer): boolean {
  for (let index = 0; index < block.length; index += 1) {
    if (block[index] !== 0) return false;
  }
  return true;
}

function tarString(block: Buffer, start: number, end: number): string {
  const slice = block.subarray(start, end);
  const zero = slice.indexOf(0);
  return slice.subarray(0, zero < 0 ? slice.length : zero).toString("utf8");
}

function tarOctal(block: Buffer, start: number, end: number): number {
  if ((block[start] & 0x80) !== 0) {
    let value = 0n;
    for (let index = start + 1; index < end; index += 1) {
      value = (value << 8n) | BigInt(block[index]!);
    }
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("The verified archive contains an oversized tar field.");
    return Number(value);
  }
  const text = tarString(block, start, end).trim();
  if (!text) return 0;
  if (!/^[0-7]+$/u.test(text)) throw new Error("The verified archive contains an invalid tar header.");
  return Number.parseInt(text, 8);
}

function verifyTarChecksum(block: Buffer): void {
  const expected = tarOctal(block, 148, 156);
  let actual = 0;
  for (let index = 0; index < TAR_BLOCK_BYTES; index += 1) {
    actual += index >= 148 && index < 156 ? 0x20 : block[index]!;
  }
  if (actual !== expected) throw new Error("The verified archive header checksum is invalid.");
}

function normalizeTarName(name: string): string {
  return name.startsWith("./") ? name.slice(2) : name;
}

async function writeAll(handle: Awaited<ReturnType<typeof open>>, chunk: Buffer): Promise<void> {
  let offset = 0;
  while (offset < chunk.length) {
    const { bytesWritten } = await handle.write(chunk, offset, chunk.length - offset, null);
    if (bytesWritten <= 0) throw new Error("The Antigravity download could not be written completely.");
    offset += bytesWritten;
  }
}

async function extractPinnedTarGz(
  archivePath: string,
  outputDirectory: string,
  asset: AntigravityReleaseAsset,
): Promise<void> {
  const source = createReadStream(archivePath);
  const gunzip = createGunzip();
  source.pipe(gunzip);
  let pending: Buffer = Buffer.alloc(0);
  let state: "header" | "data" | "skip" | "done" = "header";
  let remaining = 0;
  let padding = 0;
  let extracted = false;
  let outHandle: Awaited<ReturnType<typeof open>> | null = null;
  let written = 0;

  try {
    for await (const raw of gunzip) {
      const chunk = Buffer.from(raw as Uint8Array);
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      while (state !== "done") {
        if (state === "header") {
          if (pending.length < TAR_BLOCK_BYTES) break;
          const header = pending.subarray(0, TAR_BLOCK_BYTES);
          pending = pending.subarray(TAR_BLOCK_BYTES);
          if (isZeroBlock(header)) {
            state = "done";
            break;
          }
          verifyTarChecksum(header);
          const rawName = tarString(header, 0, 100);
          const prefix = tarString(header, 345, 500);
          const name = normalizeTarName(prefix ? `${prefix}/${rawName}` : rawName);
          const size = tarOctal(header, 124, 136);
          const typeFlag = header[156];
          padding = (TAR_BLOCK_BYTES - (size % TAR_BLOCK_BYTES)) % TAR_BLOCK_BYTES;
          if (typeFlag === 0x78 || typeFlag === 0x67) {
            remaining = size + padding;
            state = remaining > 0 ? "skip" : "header";
            continue;
          }
          const regular = typeFlag === 0 || typeFlag === 0x30;
          if (
            !regular
            || extracted
            || name !== asset.executable.name
            || name.includes("/")
            || name.includes("\\")
            || size !== asset.executable.bytes
          ) {
            throw new Error("The archive contains an unexpected or unsafe file.");
          }
          extracted = true;
          outHandle = await open(join(outputDirectory, asset.executable.name), "wx", 0o700);
          remaining = size;
          written = 0;
          state = remaining > 0 ? "data" : padding > 0 ? "skip" : "header";
          if (state !== "data") {
            await outHandle.close();
            outHandle = null;
          }
          continue;
        }
        if (state === "data") {
          if (!pending.length) break;
          const take = Math.min(remaining, pending.length);
          const slice = pending.subarray(0, take);
          pending = pending.subarray(take);
          written += take;
          if (written > asset.executable.bytes) throw new Error("An extracted file exceeded its pinned size.");
          await writeAll(outHandle!, slice);
          remaining -= take;
          if (remaining === 0) {
            await outHandle!.close();
            outHandle = null;
            if (padding > 0) {
              remaining = padding;
              padding = 0;
              state = "skip";
            } else {
              state = "header";
            }
          }
          continue;
        }
        if (state === "skip") {
          if (!pending.length) break;
          const take = Math.min(remaining, pending.length);
          pending = pending.subarray(take);
          remaining -= take;
          if (remaining === 0) state = "header";
        }
      }
    }
    if (state === "data" || (state === "skip" && remaining > 0)) {
      throw new Error("An extracted file was truncated.");
    }
    if (!extracted || written !== asset.executable.bytes) {
      throw new Error("The archive is missing an expected file.");
    }
  } finally {
    source.destroy();
    gunzip.destroy();
    await outHandle?.close().catch(() => {});
  }
}

async function checkFreeSpace(versions: string, asset: AntigravityReleaseAsset): Promise<void> {
  try {
    const disk = await statfs(versions, { bigint: true });
    const required = BigInt(requiredInstallBytes(asset) + FREE_SPACE_MARGIN);
    if (disk.bavail * disk.bsize < required) {
      throw new Error(`Antigravity needs at least ${Math.ceil(Number(required) / 1024 / 1024)} MiB of free space to install.`);
    }
  } catch (error) {
    if (error instanceof Error && error.message.includes("Antigravity needs")) throw error;
  }
}

async function installOnce(options: AntigravityInstallOptions): Promise<AntigravityRuntime> {
  const asset = options.asset === undefined ? resolveAntigravityReleaseAsset() : options.asset;
  if (!asset) throw new Error(`Google does not publish an Antigravity runtime for ${process.platform}-${process.arch}.`);
  const root = runtimeRoot(options.baseDir);
  const versions = join(root, "versions");
  const destination = join(versions, asset.sha256);
  await mkdir(versions, { recursive: true, mode: 0o700 });
  const prune = () => removeOtherVersions(versions, asset.sha256, options.inUse ?? (onCloudHome() ? versionInUse : everyVersionKept));
  const existing = await completedRelease(destination, asset);
  if (existing) {
    await options.validate?.(existing, asset.version);
    await prune();
    return existing;
  }

  const space = (options.space ?? cloudHomeSpace)();
  const refused = antigravityRoomRefusal(space, asset);
  if (refused) {
    noteSpaceRefusal(`Antigravity install: ${refused}`);
    throw new Error(refused);
  }

  if (!space) await checkFreeSpace(versions, asset);

  const staging = await mkdtemp(join(versions, `${STAGING_PREFIX}${randomUUID()}-`));
  let failed = false;
  try {
    const archivePath = join(staging, asset.format === "binary" ? "download.bin" : "download.tar.gz");
    const runtimeDirectory = join(staging, "runtime");
    await mkdir(runtimeDirectory, { mode: 0o700 });
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
    timeout.unref?.();
    try {
      const response = await (options.fetchImpl ?? fetch)(asset.url, { signal: controller.signal, redirect: "follow" });
      if (!response.ok || !response.body) throw new Error(`Google download failed (${response.status}).`);
      const finalUrl = new URL(response.url || asset.url);
      if (finalUrl.protocol !== "https:" || !ALLOWED_DOWNLOAD_HOSTS.has(finalUrl.hostname)) {
        throw new Error("The Antigravity download redirected outside Google's release hosts.");
      }
      const encoding = response.headers.get("content-encoding")?.trim().toLowerCase();
      const length = response.headers.get("content-length");
      if ((!encoding || encoding === "identity") && length && Number(length) !== asset.archiveBytes) {
        throw new Error("The Antigravity download size did not match the pinned release.");
      }
      const handle = await open(archivePath, "wx", 0o600);
      const hash = createHash("sha256");
      let downloaded = 0;
      try {
        for await (const raw of response.body as unknown as AsyncIterable<Uint8Array>) {
          const chunk = Buffer.from(raw);
          if (downloaded + chunk.length > asset.archiveBytes) {
            throw new Error("The Antigravity download exceeded its pinned size.");
          }
          await writeAll(handle, chunk);
          hash.update(chunk);
          downloaded += chunk.length;
        }
      } finally {
        await handle.close();
      }
      if (downloaded !== asset.archiveBytes || hash.digest("hex") !== asset.sha256) {
        throw new Error("The Antigravity download failed its SHA-256 or size check. Nothing was installed.");
      }
    } finally {
      clearTimeout(timeout);
    }
    const executableDestination = join(runtimeDirectory, asset.executable.name);
    if (asset.format === "binary") {
      if (asset.archiveBytes !== asset.executable.bytes) {
        throw new Error("The Antigravity download size did not match the pinned executable.");
      }
      await retryOnWindowsFileLock(() => rename(archivePath, executableDestination));
    } else {
      await extractPinnedTarGz(archivePath, runtimeDirectory, asset);
    }
    if (process.platform !== "win32") {
      await chmod(executableDestination, 0o755);
    }
    const candidate: AntigravityRuntime = {
      executablePath: executableDestination,
      source: "managed",
      version: asset.version,
    };
    await options.validate?.(candidate, asset.version);
    const record: InstallRecord = {
      sha256: asset.sha256,
      version: asset.version,
      executable: asset.executable,
    };
    await writeFile(join(runtimeDirectory, INSTALL_RECORD), `${JSON.stringify(record)}\n`, { flag: "wx", mode: 0o600 });
    try {
      await retryOnWindowsFileLock(() => rename(runtimeDirectory, destination));
    } catch (error) {
      const winner = await completedRelease(destination, asset);
      if (!winner) throw error;
    }
    const installed = await completedRelease(destination, asset);
    if (!installed) throw new Error("The installed Antigravity runtime is incomplete.");
    await prune();
    return installed;
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    try {
      await retryOnWindowsFileLock(() => rm(staging, { recursive: true, force: true }));
    } catch (cleanupError) {
      const detail = cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
      console.warn(`antigravity: could not remove the install folder ${staging} (${detail})${failed ? "" : "; the install itself succeeded"}`);
    }
  }
}

export function installAntigravityRuntime(options: AntigravityInstallOptions = {}): Promise<AntigravityRuntime> {
  const key = runtimeRoot(options.baseDir);
  const existing = installs.get(key);
  if (existing) return existing;
  const running = savedTools().then(() => installOnce(options)).finally(() => installs.delete(key));
  installs.set(key, running);
  return running;
}

export function antigravityManagedInstallAvailable(): boolean {
  return resolveAntigravityReleaseAsset() !== null;
}
