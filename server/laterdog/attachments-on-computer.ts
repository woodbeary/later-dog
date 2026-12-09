import { open } from "node:fs/promises";
import { join } from "node:path";
import { PART_BYTES, quote } from "./computer-runs.ts";
import { isAttachmentName } from "./engine-attachments.ts";

export const COMPUTER_ATTACHMENTS = "attachments";
export const COMPUTER_ATTACHMENTS_SHOWN = `~/${COMPUTER_ATTACHMENTS}`;
const PARTS = `${COMPUTER_ATTACHMENTS}/.parts`;

const NAME = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.[a-z0-9]{1,8}";
const NAMED = new RegExp(`attachments/(${NAME})(?![A-Za-z0-9])`, "g");
const ABSOLUTE = new RegExp(`/[^\\s'"\`;|&<>()$]*?/attachments/(${NAME})(?![A-Za-z0-9])`, "g");
const TAG = /<attached-(?:file|image) path="([^"]*)" name="([^"]*)" \/>/g;

export interface AttachmentComputer {
  computerId?: string;
  exec(command: string, timeoutMs: number): Promise<{ exitCode: number | null; stdout: string }>;
  write(path: string, bytes: Uint8Array): Promise<void>;
}

export interface CommandAttachments {
  owned(name: string): string | null;
  computer(): Promise<AttachmentComputer | null>;
}

export function namedAttachments(command: string): string[] {
  return [...new Set([...command.matchAll(NAMED)].map((match) => match[1]!))];
}

export function pointAtComputer(command: string, home: string, names: readonly string[]): string {
  const placed = new Set(names);
  const there = `${home.replace(/\/+$/, "")}/${COMPUTER_ATTACHMENTS}`;
  return command.replace(ABSOLUTE, (whole, name: string) => placed.has(name) && !whole.startsWith(`${there}/`) ? `${there}/${name}` : whole);
}

export async function placeAttachment(computer: AttachmentComputer, home: string, name: string, source: string, options: { timeoutMs: number; partBytes?: number }): Promise<void> {
  const partBytes = options.partBytes ?? PART_BYTES;
  const file = await open(source, "r");
  const written: string[] = [];
  try {
    const { size } = await file.stat();
    const count = Math.max(1, Math.ceil(size / partBytes));
    for (let index = 0; index < count; index += 1) {
      const length = Math.min(partBytes, size - index * partBytes);
      const part = Buffer.alloc(length);
      const { bytesRead } = await file.read(part, 0, length, index * partBytes);
      if (bytesRead !== length) throw new Error("The attached file changed while it was being copied to the cloud computer, so nothing was run; try again.");
      const path = `${PARTS}/${name}.${String(index).padStart(4, "0")}`;
      await computer.write(path, part);
      written.push(`${home}/${path}`);
    }
    const parts = written.map(quote).join(" ");
    const whole = quote(`${home}/${PARTS}/${name}`);
    const target = quote(`${home}/${COMPUTER_ATTACHMENTS}/${name}`);
    const joined = await computer.exec(`cat ${parts} > ${whole} && test "$(wc -c < ${whole})" -eq ${size} && mv -f ${whole} ${target}; joined=$?; rm -f ${parts} ${whole}; exit $joined`, options.timeoutMs);
    written.length = 0;
    if (joined.exitCode !== 0) throw new Error("The attached file did not arrive whole on the cloud computer, so nothing was run; try again.");
  } finally {
    await file.close();
    if (written.length) await computer.exec(`rm -f ${written.map(quote).join(" ")}`, options.timeoutMs).catch(() => null);
  }
}

export function createAttachmentCarrier(options: { timeoutMs?: number; partBytes?: number } = {}) {
  const homes = new Map<string, string>();
  const placed = new Set<string>();
  const placing = new Map<string, Promise<void>>();
  const timeoutMs = options.timeoutMs ?? 30_000;

  const homeOf = async (computer: AttachmentComputer): Promise<string | null> => {
    const known = computer.computerId ? homes.get(computer.computerId) : undefined;
    if (known) return known;
    const asked = await computer.exec(`printf %s "$HOME"`, timeoutMs);
    const home = asked.exitCode === 0 ? asked.stdout.trim() : "";
    if (!home.startsWith("/")) return null;
    if (computer.computerId) homes.set(computer.computerId, home);
    return home;
  };

  return async function carry(command: string, chat: CommandAttachments): Promise<string> {
    const wanted = namedAttachments(command).filter((name) => isAttachmentName(name));
    const owned = wanted.map((name) => ({ name, path: chat.owned(name) })).filter((entry): entry is { name: string; path: string } => entry.path !== null);
    if (!owned.length) return command;
    const computer = await chat.computer();
    if (!computer) return command;
    const home = await homeOf(computer);
    if (!home) return command;
    for (const { name, path } of owned) {
      const key = `${computer.computerId ?? ""}/${name}`;
      if (placed.has(key)) continue;
      let pending = placing.get(key);
      if (!pending) {
        pending = placeAttachment(computer, home, name, path, { timeoutMs, partBytes: options.partBytes })
          .then(() => { placed.add(key); })
          .finally(() => placing.delete(key));
        placing.set(key, pending);
      }
      await pending;
    }
    return pointAtComputer(command, home, owned.map((entry) => entry.name));
  };
}

export function computerAttachmentNote(text: string, dir: string): string {
  const lines: string[] = [];
  for (const match of text.matchAll(TAG)) {
    const path = match[1]!;
    const name = path.slice(path.lastIndexOf("/") + 1);
    if (path !== join(dir, name) || !isAttachmentName(name)) continue;
    lines.push(`- ${match[2]}: ${COMPUTER_ATTACHMENTS_SHOWN}/${name}`);
  }
  if (!lines.length) return text;
  return `${text}\n\n[later.dog: on your cloud computer, a command that names an attached file finds it at:\n${[...new Set(lines)].join("\n")}]`;
}
