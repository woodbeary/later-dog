import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, utimesSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { gunzipSync } from "node:zlib";
import { z } from "zod";

import { writeFileAtomic } from "../atomic.ts";
import type { CodeMap, TreeState } from "./code-map-indexer.ts";

const VERSION: CodeMap["version"] = 1;

export const STORE_LIMITS = {
  compressedBytes: 16 * 1024 * 1024,
  mapBytes: 64_000_000,
  snapshots: 6,
  repositoryBytes: 32 * 1024 * 1024,
  homeBytes: 128 * 1024 * 1024,
} as const;

export type StoreLimits = { -readonly [K in keyof typeof STORE_LIMITS]: number };

export interface RepositoryRef {
  home: string;
  repository: string;
}

export interface StoredMap {
  file: string;
  map: CodeMap;
  bytes: number;
}

const SNAPSHOT = /^(?:[0-9a-f]{40,64}|nogit)\.(?:clean|[0-9a-f]{16})\.json\.gz$/;
const FOLDER = /^[0-9a-f]{32}$/;

const within = z.string().min(1).max(240).refine(
  (path) => !path.startsWith("/") && !path.includes("\\") && !path.includes("\0") && !path.split("/").includes(".."),
  "a path inside the repository",
);
const word = z.string().max(120);
const count = z.number().int().min(0);
const commit = z.string().regex(/^[0-9a-f]{40,64}$/).nullable();
const tree = z.string().regex(/^[0-9a-f]{64}$/);

export const treeStateSchema: z.ZodType<TreeState> = z.object({ commit, dirty: z.boolean(), tree });

const symbol = z.object({
  name: word,
  container: word.optional(),
  kind: z.enum(["function", "class", "method", "interface", "type", "enum", "variable", "namespace"]),
  signature: z.string().max(160),
  line: count,
  endLine: count,
  exported: z.boolean(),
});

const fileSchema = z.object({
  blob: z.string().regex(/^[0-9a-f]{40,64}$/),
  symbols: z.array(symbol).max(500),
  imports: z.array(z.object({
    spec: z.string().max(240),
    to: within.nullable(),
    names: z.array(z.tuple([z.string().max(240), z.string().max(240)])),
    reexport: z.literal(true).optional(),
  })).max(400),
  exports: z.array(z.object({ name: word, local: z.string().max(240) })).max(500),
  calls: z.array(z.tuple([word, word, count, z.number().int().min(-1)])).max(4_000),
  partial: z.literal(true).optional(),
});

const mapSchema: z.ZodType<CodeMap> = z.object({
  version: z.literal(VERSION),
  commit,
  dirty: z.boolean(),
  tree,
  files: z.record(within, fileSchema),
  truncated: z.array(z.string().max(40)).max(10),
});

function unpack(bytes: Uint8Array): unknown {
  if (bytes.byteLength > STORE_LIMITS.compressedBytes) throw new Error("the code map is too large");
  return JSON.parse(gunzipSync(bytes, { maxOutputLength: STORE_LIMITS.mapBytes }).toString("utf8"));
}

export const decodeMap = (bytes: Uint8Array): CodeMap => mapSchema.parse(unpack(bytes));

function homeFolder(home: string): string {
  if (!isAbsolute(home)) throw new Error("the home data folder must be an absolute path");
  return join(home, "code-map");
}

export function repositoryFolder({ home, repository }: RepositoryRef): string {
  if (!repository || repository.length > 1_000) throw new Error("name the repository");
  return join(homeFolder(home), createHash("sha256").update(repository).digest("hex").slice(0, 32));
}

export function prepareRepositoryFolder(ref: RepositoryRef): string {
  const folder = repositoryFolder(ref);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  return folder;
}

export const incomingFile = (ref: RepositoryRef): string => join(prepareRepositoryFolder(ref), `incoming-${randomUUID()}`);

export const snapshotName = (state: TreeState): string =>
  `${state.commit ?? "nogit"}.${state.dirty ? state.tree.slice(0, 16) : "clean"}.json.gz`;

interface Snapshot {
  name: string;
  file: string;
  bytes: number;
  savedAt: number;
}

function snapshotsIn(folder: string): Snapshot[] {
  let names: string[];
  try {
    names = readdirSync(folder);
  } catch {
    return [];
  }
  return names.filter((name) => SNAPSHOT.test(name)).flatMap((name) => {
    const file = join(folder, name);
    try {
      const stat = statSync(file);
      return [{ name, file, bytes: stat.size, savedAt: stat.mtimeMs }];
    } catch {
      return [];
    }
  }).sort((a, b) => b.savedAt - a.savedAt || a.name.localeCompare(b.name));
}

export const snapshotFiles = (ref: RepositoryRef): string[] => snapshotsIn(repositoryFolder(ref)).map((snapshot) => snapshot.file);

const decoded = new Map<string, { bytes: number; savedAt: number; map: CodeMap }>();
const DECODED_KEPT = 2;

function open(snapshot: Snapshot): CodeMap | null {
  const held = decoded.get(snapshot.file);
  if (held && held.bytes === snapshot.bytes && held.savedAt === snapshot.savedAt) return held.map;
  try {
    const map = unpack(readFileSync(snapshot.file)) as CodeMap;
    if (map.version !== VERSION) return null;
    decoded.delete(snapshot.file);
    decoded.set(snapshot.file, { bytes: snapshot.bytes, savedAt: snapshot.savedAt, map });
    for (const file of decoded.keys()) {
      if (decoded.size <= DECODED_KEPT) break;
      decoded.delete(file);
    }
    return map;
  } catch {
    return null;
  }
}

export function loadMap(ref: RepositoryRef, state?: TreeState): CodeMap | null {
  const snapshots = snapshotsIn(repositoryFolder(ref));
  const preferred = state ? [
    ...snapshots.filter((snapshot) => snapshot.name === snapshotName(state)),
    ...snapshots.filter((snapshot) => snapshot.name.startsWith(`${state.commit ?? "nogit"}.`)),
    ...snapshots,
  ] : snapshots;
  for (const snapshot of new Set(preferred)) {
    const map = open(snapshot);
    if (map) return map;
  }
  return null;
}

export function keepMap(ref: RepositoryRef, state: TreeState, bytes: Uint8Array, limits: StoreLimits = STORE_LIMITS): string {
  if (bytes.byteLength > STORE_LIMITS.compressedBytes) throw new Error("the code map is too large");
  const folder = prepareRepositoryFolder(ref);
  const file = join(folder, snapshotName(treeStateSchema.parse(state)));
  writeFileAtomic(file, bytes, { mode: 0o600 });
  decoded.delete(file);
  const newest = snapshotsIn(folder)[0];
  if (newest && newest.file !== file) {
    const after = new Date(newest.savedAt + 1);
    utimesSync(file, after, after);
  }
  prune(ref, file, limits);
  return file;
}

export function saveMap(ref: RepositoryRef, bytes: Uint8Array, limits: StoreLimits = STORE_LIMITS): StoredMap {
  const map = decodeMap(bytes);
  return { file: keepMap(ref, map, bytes, limits), map, bytes: bytes.byteLength };
}

const ABANDONED_MS = 60 * 60_000;

function dropAbandoned(folder: string): void {
  for (const name of readdirSync(folder)) {
    if (!name.startsWith("incoming-")) continue;
    const file = join(folder, name);
    try {
      if (Date.now() - statSync(file).mtimeMs > ABANDONED_MS) rmSync(file, { force: true });
    } catch {}
  }
}

function drop(snapshot: Snapshot): void {
  decoded.delete(snapshot.file);
  rmSync(snapshot.file, { force: true });
}

export function prune(ref: RepositoryRef, keep: string, limits: StoreLimits = STORE_LIMITS): void {
  let held = 0;
  snapshotsIn(repositoryFolder(ref)).forEach((snapshot, index) => {
    held += snapshot.bytes;
    if (snapshot.file !== keep && (index >= limits.snapshots || held > limits.repositoryBytes)) drop(snapshot);
  });
  const root = homeFolder(ref.home);
  const folders = readdirSync(root).filter((name) => FOLDER.test(name)).map((name) => join(root, name));
  folders.forEach(dropAbandoned);
  let total = 0;
  for (const snapshot of folders.flatMap(snapshotsIn).sort((a, b) => b.savedAt - a.savedAt)) {
    total += snapshot.bytes;
    if (snapshot.file !== keep && total > limits.homeBytes) drop(snapshot);
  }
}
