import { readMacReport } from "./mac-waits.ts";

export const MAC_PART = 256 * 1024;

export interface MacRead {
  computer_id?: string;
  action: "read_file";
  folder_id?: string;
  path: string;
  encoding: "base64";
  offset?: number;
  length?: number;
}

export class MacReadFailure extends Error {
  readonly kind: "refused" | "busy" | "changed" | "unreadable";

  constructor(kind: MacReadFailure["kind"], message: string) {
    super(message);
    this.kind = kind;
  }
}

const UNREADABLE = "The Mac did not send the file";
const CHANGED = "The file changed while it was being read from the Mac";

interface Reply {
  busy?: unknown;
  isError?: boolean;
  content?: Array<{ type?: string; text?: string }>;
}

function macPart(answer: unknown): { bytes: Buffer; size?: number } {
  const reply = answer as Reply | null;
  const text = Array.isArray(reply?.content) ? reply.content.find((entry) => entry.type === "text")?.text : undefined;
  if (reply?.busy === true || readMacReport(answer)?.busy === true) throw new MacReadFailure("busy", text ?? "The Mac is busy");
  if (reply?.isError) throw new MacReadFailure("refused", text ?? "The Mac refused to read the file");
  const report = readMacReport(answer) as { content?: unknown; encoding?: unknown; size?: unknown } | null;
  if (typeof report?.content !== "string" || report.encoding !== "base64") throw new MacReadFailure("unreadable", UNREADABLE);
  return { bytes: Buffer.from(report.content, "base64"), ...(typeof report.size === "number" ? { size: report.size } : {}) };
}

export async function readMacFileParts(
  base: MacRead,
  read: (operation: MacRead) => Promise<unknown>,
  take: (bytes: Buffer, size: number) => void | Promise<void>,
): Promise<number> {
  let offset = 0;
  let size: number | undefined;
  do {
    const part = macPart(await read({ ...base, offset, length: MAC_PART }));
    const whole = part.size ?? offset + part.bytes.length;
    if (size !== undefined && whole !== size) throw new MacReadFailure("changed", CHANGED);
    size = whole;
    await take(part.bytes, size);
    offset += part.bytes.length;
    if (!part.bytes.length && offset < size) throw new MacReadFailure("changed", CHANGED);
  } while (offset < size);
  if (offset !== size) throw new MacReadFailure("changed", CHANGED);
  return size;
}
