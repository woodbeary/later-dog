import { cpSync, lstatSync, mkdirSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { claudeProjectSlug, claudeSessionWorkspace } from "./claude-project.ts";
import type { HomeSpace } from "./disk-budget.ts";
import { fitsOnHome, noRoomFor } from "./space-checks.ts";

export interface CarriedSession {
  sessionId: string;
  copied: string[];
}

function plainEntry(path: string): "file" | "folder" | undefined {
  try {
    const info = lstatSync(path);
    if (info.isSymbolicLink()) return undefined;
    return info.isFile() ? "file" : info.isDirectory() ? "folder" : undefined;
  } catch {
    return undefined;
  }
}

function plainBytes(path: string): number {
  const kind = plainEntry(path);
  if (kind === "file") return lstatSync(path).size;
  if (kind !== "folder") return 0;
  let names: string[] = [];
  try { names = readdirSync(path); } catch { return 0; }
  return names.reduce((sum, name) => sum + plainBytes(join(path, name)), 0);
}

export type CarryRoom = (bytes: number) => string | null;

export class CarryRefused extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = "CarryRefused";
  }
}

export function carryRoom(space: HomeSpace | null): CarryRoom {
  return (bytes) => {
    if (!space) return null;
    if (space.level === "full" && !fitsOnHome(space, bytes)) return "the home's disk is full";
    return noRoomFor(space, bytes, "the session copy");
  };
}

export function carryRefusedNotice(reason: string): string {
  return `${reason.charAt(0).toUpperCase()}${reason.slice(1)}, so this chat's session was not copied to the account it moved to; the dog picks up from the chat's messages instead.`;
}

export function carryClaudeSession(input: { sessionId: unknown; cwd: string; fromConfigDir: string; toConfigDir: string; room?: CarryRoom }): CarriedSession | undefined {
  const { sessionId, cwd, fromConfigDir, toConfigDir } = input;
  if (typeof sessionId !== "string" || fromConfigDir === toConfigDir) return undefined;
  const { physical, source } = claudeSessionWorkspace(cwd, fromConfigDir, sessionId);
  if (!source) return undefined;
  const project = join("projects", claudeProjectSlug(physical));
  const sourceProject = join("projects", claudeProjectSlug(source));
  for (const folder of ["projects", project, "file-history"]) {
    const entry = lstatSync(join(toConfigDir, folder), { throwIfNoEntry: false });
    if (entry && !entry.isDirectory()) return undefined;
  }
  const pieces: Array<{ from: string; to: string; piece: string }> = [];
  for (const [fromPiece, piece] of [
    [join(sourceProject, `${sessionId}.jsonl`), join(project, `${sessionId}.jsonl`)],
    [join(sourceProject, sessionId), join(project, sessionId)],
    [join("file-history", sessionId), join("file-history", sessionId)],
  ] as const) {
    const from = join(fromConfigDir, fromPiece);
    if (plainEntry(dirname(from)) !== "folder" || !plainEntry(from)) continue;
    const to = join(toConfigDir, piece);
    if (lstatSync(to, { throwIfNoEntry: false })?.isSymbolicLink()) return undefined;
    pieces.push({ from, to, piece });
  }
  const refused = input.room?.(pieces.reduce((sum, { from }) => sum + plainBytes(from), 0));
  if (refused) throw new CarryRefused(refused);
  const copied: string[] = [];
  for (const { from, to, piece } of pieces) {
    mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
    cpSync(from, to, { recursive: true, force: true, preserveTimestamps: true, filter: (source, destination) => plainEntry(source) !== undefined && !lstatSync(destination, { throwIfNoEntry: false })?.isSymbolicLink() });
    copied.push(piece);
  }
  return { sessionId, copied };
}
