import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, normalize } from "node:path";

export interface ComputerFiles {
  read(path: string): Promise<Uint8Array>;
}

export type FilePlace = "cloud-computer" | "local-vm" | "folders";

export function missingFileText(path: string, place: FilePlace): string {
  if (place === "local-vm") return `No file was found at ${path}. Save it under /home/cua/workspace (or your working folder) and pass its exact path.`;
  if (place === "cloud-computer") {
    return `No file was found at ${path} in your folders or on your cloud computer. Pass the exact path of the finished file: one in your working folder, or one on your cloud computer such as /tmp/out/report.pdf.`;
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

export async function withComputerFile<T>(path: string, files: ComputerFiles, use: (local: { path: string; root: string }) => Promise<T>): Promise<T> {
  const wanted = normalize(path.trim());
  const name = basename(wanted);
  if (!isAbsolute(wanted) || !name || name === "." || name === "..") throw notFound(path);
  let bytes: Uint8Array;
  try {
    bytes = await files.read(wanted);
  } catch (error) {
    if (missingFile(error)) throw notFound(path);
    throw Object.assign(error instanceof Error ? error : new Error(String(error)), { status: statusOf(error) ?? 502 });
  }
  const root = await mkdtemp(join(tmpdir(), "laterdog-attach-"));
  try {
    const local = join(root, name);
    await writeFile(local, bytes, { mode: 0o600 });
    return await use({ path: local, root });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
