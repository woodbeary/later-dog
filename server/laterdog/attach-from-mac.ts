import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join, posix } from "node:path";
import { fileType } from "../../shared/file-types.ts";
import { extensionForMime, IMAGE_MAX_BYTES } from "../attachments.ts";
import { MacReadFailure, readMacFileParts, type MacRead } from "./mac-file.ts";

export const MAC_ATTACH_MAX_BYTES = 25 * 1024 * 1024;
export const MAC_ATTACH_READ_MS = 5 * 60_000;
const SAFE_EXTENSION = /^\.[A-Za-z0-9]{1,16}$/;

const megabytes = (bytes: number) => (bytes / 1_048_576).toFixed(1);

export const MAC_ATTACH_WORDS = {
  path: "Pass the file's path on their Mac, such as ~/Desktop/photo.png.",
  cloudOnly: "Attaching straight from their Mac works only in later.dog Cloud, so nothing was attached.",
  notAllowed: "This dog isn't allowed to use their Mac, so it can't attach a file from it.",
  outside: "Their Mac only shares files inside its home folder, so nothing was attached. Copy the file into the home folder there and attach the copy. The path cannot contain '..', ':' or a backslash.",
  tooBig: "A file from their Mac can be at most 25 MB and that one is bigger, so nothing was attached. Make a smaller copy or zip on the Mac, or tell them where it is.",
  imageTooBig: (bytes: number) => `That image is ${megabytes(bytes)} MB and an image can be at most 10 MB, so nothing was attached. Make a smaller copy in the home folder on their Mac and attach that.`,
  slow: "Reading that file from their Mac took too long, so nothing was attached. Try once more while the Mac is awake, or attach a smaller copy.",
  busy: "Their Mac is busy with other actions, so nothing was attached. Try again in a minute.",
  changed: "That file changed while it was being read from their Mac, so nothing was attached. Wait until it is finished, then attach it again.",
  card: "It will be posted in this chat.",
  disconnected: "Their Mac disconnected while the file was being read, so nothing was attached. Try again once it is back.",
  missing: (path: string) => `No file was found at ${path} on their Mac. List its folder with shared_computer (list_files) and pass the exact name.`,
  refused: (words: string) => `Their Mac did not give that file, so nothing was attached: ${words}`,
};

export function macPathHint(path: string): string {
  return /^\s*(\/Users\/|~\/|(Desktop|Documents|Downloads|Movies|Pictures)\/)/.test(path) ? " If that file is on their Mac, call attach_file again with computer \"mac\"." : "";
}

const refusal = (status: number, message: string) => Object.assign(new Error(message), { status });

function readFailure(error: unknown, path: string): unknown {
  if (error instanceof MacReadFailure) {
    if (error.kind === "busy") return refusal(503, MAC_ATTACH_WORDS.busy);
    if (error.kind === "changed") return refusal(409, MAC_ATTACH_WORDS.changed);
    if (/\bENOENT\b|\bENOTDIR\b/.test(error.message)) return refusal(404, MAC_ATTACH_WORDS.missing(path));
    if (/home folder\.|relative path inside the shared folder/.test(error.message)) return refusal(403, MAC_ATTACH_WORDS.outside);
    if (/over 25 MiB/.test(error.message)) return refusal(413, MAC_ATTACH_WORDS.tooBig);
    return refusal(502, MAC_ATTACH_WORDS.refused(error.message));
  }
  const words = error instanceof Error ? error.message : "";
  if (words.startsWith("Computer action timed out")) return refusal(504, MAC_ATTACH_WORDS.slow);
  if (words.includes("busy with other actions")) return refusal(503, MAC_ATTACH_WORDS.busy);
  if (words.includes("may have completed")) return refusal(503, MAC_ATTACH_WORDS.disconnected);
  return error;
}

export interface MacAttachDeps {
  read(operation: MacRead, alreadyAllowed: boolean): Promise<unknown>;
  now?(): number;
}

export interface MacCopy {
  path: string;
  root: string;
  name: string;
}

export async function withMacFile<T>(
  wanted: { path: string; computerId: string },
  deps: MacAttachDeps,
  use: (copy: MacCopy) => Promise<T>,
): Promise<T> {
  const path = wanted.path.trim();
  const name = posix.basename(path);
  if (!path || path.length > 2048 || !name || name === "." || name === ".." || name === "~") throw refusal(400, MAC_ATTACH_WORDS.path);
  const image = extensionForMime(fileType(name)) !== null;
  const limit = image ? IMAGE_MAX_BYTES : MAC_ATTACH_MAX_BYTES;
  const now = deps.now ?? Date.now;
  const root = await mkdtemp(join(tmpdir(), "laterdog-attach-"));
  try {
    const extension = extname(name);
    const local = join(root, SAFE_EXTENSION.test(extension) ? `file${extension}` : "file");
    const out = await open(local, "wx", 0o600);
    try {
      let started: number | undefined;
      let written = 0;
      await readMacFileParts(
        { computer_id: wanted.computerId, action: "read_file", path, encoding: "base64" },
        (operation) => deps.read(operation, (operation.offset ?? 0) > 0),
        async (bytes, size) => {
          if (size > limit) throw refusal(413, image && size <= MAC_ATTACH_MAX_BYTES ? MAC_ATTACH_WORDS.imageTooBig(size) : MAC_ATTACH_WORDS.tooBig);
          await out.appendFile(bytes);
          written += bytes.length;
          started ??= now();
          if (written < size && now() - started > MAC_ATTACH_READ_MS) throw refusal(504, MAC_ATTACH_WORDS.slow);
        },
      );
    } catch (error) {
      throw readFailure(error, path);
    } finally {
      await out.close();
    }
    return await use({ path: local, root, name });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
