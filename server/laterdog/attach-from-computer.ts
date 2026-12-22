import { mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, normalize } from "node:path";
import { FILE_MAX_BYTES } from "../attachments.ts";
import { PART_BYTES, quote, type BoxExec } from "./computer-runs.ts";

export interface ComputerFiles {
  read(path: string): Promise<Uint8Array>;
  exec(command: string, timeoutMs: number): Promise<BoxExec>;
}

const SPLIT_MS = 60_000;
const NO_FILE = 44;
const TOO_BIG = 45;
const PARTS_FOLDER = /^\/tmp\/laterdog-attach\.[A-Za-z0-9]{6}$/;
const PART_NAME = /^part\.[a-z]{4}$/;

export function splitForAttaching(path: string, maxBytes = FILE_MAX_BYTES, partBytes = PART_BYTES): string {
  return [
    `f=${quote(path)}`,
    `[ -f "$f" ] || exit ${NO_FILE}`,
    `size=$(wc -c < "$f" | tr -d ' ') || exit 1`,
    `[ "$size" -le ${maxBytes} ] || exit ${TOO_BIG}`,
    `d=$(mktemp -d /tmp/laterdog-attach.XXXXXX) || exit 1`,
    `split -b ${partBytes} -a 4 "$f" "$d/part." || { rm -rf "$d"; exit 1; }`,
    `printf '%s\\n' "$d"`,
    `LC_ALL=C ls -1 "$d"`,
  ].join("\n");
}

export type FilePlace = "cloud-computer" | "local-vm" | "folders";

export function missingFileText(path: string, place: FilePlace): string {
  if (place === "local-vm") return `No file was found at ${path}. Save it under /home/cua/workspace (or your working folder) and pass its exact path.`;
  if (place === "cloud-computer") {
    return `No file was found at ${path} in your folders or on your cloud computer. Pass the exact path of the finished file: one in your working folder such as report.pdf, or the full path of one on your cloud computer.`;
  }
  return `No file was found at ${path}. Save it in your working folder and pass its exact path.`;
}

function statusOf(error: unknown): number | undefined {
  const failure = error as { status?: unknown; httpStatus?: unknown } | null;
  const status = typeof failure?.status === "number" ? failure.status : failure?.httpStatus;
  return typeof status === "number" && status >= 400 && status < 600 ? status : undefined;
}

export function missingFile(error: unknown): boolean {
  return statusOf(error) === 404;
}

const notFound = (path: string) => Object.assign(new Error(`No file was found at ${path}.`), { status: 404 });

const tooBig = () => Object.assign(new Error(`file exceeds ${FILE_MAX_BYTES} bytes`), { status: 413 });
const failed = (message: string, status: number) => Object.assign(new Error(message), { status });

async function copyInParts(files: ComputerFiles, wanted: string, asked: string, local: string): Promise<void> {
  const split = await files.exec(splitForAttaching(wanted), SPLIT_MS);
  if (split.exitCode === NO_FILE) throw notFound(asked);
  if (split.exitCode === TOO_BIG) throw tooBig();
  if (split.exitCode !== 0) throw failed(`Splitting ${asked} into parts on the cloud computer failed: ${(split.stderr || split.stdout).trim().slice(-300) || `exit ${split.exitCode}`}`, 502);
  const [folder = "", ...parts] = split.stdout.split("\n").map((line) => line.trim()).filter(Boolean);
  try {
    if (!PARTS_FOLDER.test(folder) || !parts.length || !parts.every((part) => PART_NAME.test(part))) {
      throw failed(`The cloud computer split ${asked} into parts it did not list as expected.`, 502);
    }
    const out = await open(local, "wx", 0o600);
    try {
      for (const part of parts) await out.write(await files.read(`${folder}/${part}`));
    } finally {
      await out.close();
    }
  } finally {
    if (PARTS_FOLDER.test(folder)) await files.exec(`rm -rf -- ${quote(folder)}`, SPLIT_MS).catch(() => null);
  }
}

async function copyFromComputer(files: ComputerFiles, wanted: string, asked: string, local: string): Promise<void> {
  let bytes: Uint8Array;
  try {
    bytes = await files.read(wanted);
  } catch (error) {
    if (missingFile(error)) throw notFound(asked);
    if (statusOf(error) === 413) return copyInParts(files, wanted, asked, local);
    throw Object.assign(error instanceof Error ? error : new Error(String(error)), { status: statusOf(error) ?? 502 });
  }
  await writeFile(local, bytes, { mode: 0o600 });
}

export async function withComputerFile<T>(path: string, files: ComputerFiles, use: (local: { path: string; root: string }) => Promise<T>): Promise<T> {
  const wanted = normalize(path.trim());
  const name = basename(wanted);
  if (!isAbsolute(wanted) || !name || name === "." || name === "..") throw notFound(path);
  const root = await mkdtemp(join(tmpdir(), "laterdog-attach-"));
  try {
    const local = join(root, name);
    await copyFromComputer(files, wanted, path, local);
    return await use({ path: local, root });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
