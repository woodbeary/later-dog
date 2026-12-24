import { spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { dirname, isAbsolute, join, posix, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

import type { CodeFile, CodeImport, CodeMap, CodeSymbol, SymbolKind, TreeState } from "./code-map-indexer.ts";
import { incomingFile, keepMap, loadMap, saveMap, snapshotFiles, treeStateSchema, type RepositoryRef } from "./code-map-store.ts";

export type { RepositoryRef, TreeState };

export const NO_INDEX = "no index, use normal search";
export const STALE_WARNING = "the tree differs from the indexed one, so lines and callers may be out of date";
export const UNCHECKED_WARNING = "the tree was not checked against this index";
export const MAX_ANSWER_CHARS = 32_000;

const INDEX_TIMEOUT_MS = 300_000;
const STATE_TIMEOUT_MS = 60_000;
const PAGE_SIZE = 25;
const MAX_DEPTH = 4;
const IMPACT_DEPTH = 6;
const MAX_CALLERS = 500;
const MAX_DEPENDENTS = 1_000;
const MAX_ASKED = 200;
const TEST_FILE = /\.(?:test|spec|node-test|e2e)\.[^./]+$|(?:^|\/)(?:__tests__|tests?)\//;

export type CurrentTree = { root: string } | { state: TreeState };

export interface QueryInput extends RepositoryRef {
  at?: CurrentTree;
  page?: number;
}

export interface IndexInput extends RepositoryRef {
  root: string;
  exact?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface IndexReport extends TreeState {
  files: number;
  symbols: number;
  calls: number;
  truncated: string[];
  bytes: number;
  parsed?: number;
  reused?: number;
  skipped?: Record<string, number>;
}

export interface Missing {
  found: false;
  note: typeof NO_INDEX;
}

export interface Indexed {
  found: true;
  sha: string | null;
  dirty: boolean;
  stale: boolean | null;
  warning?: string;
  partial?: true;
  note?: string;
}

export interface Paged {
  page: number;
  total: number;
  more: boolean;
}

export interface SymbolHit {
  id: string;
  name: string;
  kind: SymbolKind;
  signature: string;
  file: string;
  line: number;
  endLine: number;
  exported: boolean;
}

export type Confidence = "likely" | "possible";

export interface CallerHit {
  id: string;
  file: string;
  symbol: string;
  line: number;
  depth: number;
  confidence: Confidence;
}

export interface SymbolAnswer extends Indexed, Paged {
  matches: SymbolHit[];
  imports?: string[];
  importedBy?: string[];
}

export interface CallersAnswer extends Indexed, Paged {
  definitions: SymbolHit[];
  callers: CallerHit[];
  capped?: true;
}

export interface ImpactAnswer extends Indexed {
  changed: string[];
  unknown: string[];
  files: { file: string; distance: number }[];
  totalFiles: number;
  exports: string[];
  totalExports: number;
  tests: string[];
  totalTests: number;
  page: number;
  more: boolean;
  capped?: true;
}

export function indexerScript(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [join(here, "code-map-indexer.ts"), join(here, "code-map-indexer.js"), join(here, "laterdog", "code-map-indexer.js")];
  return candidates.find((path) => existsSync(path)) ?? candidates[2]!;
}

const INHERITED = ["PATH", "HOME", "USERPROFILE", "SystemRoot", "XDG_CONFIG_HOME"];
const OUTPUT_CHARS = 64_000;

function runScript(args: string[], options: { timeoutMs: number; signal?: AbortSignal }): Promise<Record<string, unknown>> {
  const env: Record<string, string> = { ELECTRON_RUN_AS_NODE: "1" };
  for (const name of INHERITED) if (process.env[name] !== undefined) env[name] = process.env[name]!;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--max-old-space-size=1024", indexerScript(), ...args], {
      stdio: ["ignore", "pipe", "ignore"], env, timeout: options.timeoutMs, killSignal: "SIGKILL", signal: options.signal,
    });
    let output = "";
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => { output = (output + chunk).slice(-OUTPUT_CHARS); });
    child.on("error", reject);
    child.on("close", (code) => {
      let answer: Record<string, unknown>;
      try {
        answer = JSON.parse(output.trim().split("\n").at(-1)!) as Record<string, unknown>;
      } catch {
        reject(new Error(code === null ? "the indexer did not finish in time" : `the indexer stopped with code ${code}`));
        return;
      }
      if (answer.ok === true) resolve(answer);
      else reject(new Error(String(answer.error)));
    });
  });
}

let indexing: Promise<unknown> = Promise.resolve();

export function indexRepository(input: IndexInput): Promise<IndexReport> {
  const run = async (): Promise<IndexReport> => {
    const incoming = incomingFile(input);
    const previous = snapshotFiles(input)[0];
    try {
      const answer = await runScript(["index", input.root, "--out", incoming, ...(previous ? ["--previous", previous] : []), ...(input.exact ? ["--exact"] : [])], {
        timeoutMs: input.timeoutMs ?? INDEX_TIMEOUT_MS, signal: input.signal,
      });
      const { commit, dirty, tree, files, symbols, calls, truncated, parsed, reused, skipped } = answer as unknown as Required<IndexReport>;
      const bytes = readFileSync(incoming);
      keepMap(input, { commit, dirty, tree }, bytes);
      return { commit, dirty, tree, files, symbols, calls, truncated, bytes: bytes.byteLength, parsed, reused, skipped };
    } finally {
      rmSync(incoming, { force: true });
    }
  };
  const next = indexing.then(run, run);
  indexing = next.catch(() => {});
  return next;
}

export function importRepositoryMap(input: RepositoryRef & { bytes: Uint8Array }): IndexReport {
  const { map, bytes } = saveMap(input, input.bytes);
  const files = Object.values(map.files);
  return {
    commit: map.commit,
    dirty: map.dirty,
    tree: map.tree,
    files: files.length,
    symbols: files.reduce((total, file) => total + file.symbols.length, 0),
    calls: files.reduce((total, file) => total + file.calls.length, 0),
    truncated: map.truncated,
    bytes,
  };
}

async function currentState(at: CurrentTree | undefined): Promise<TreeState | null> {
  if (!at) return null;
  try {
    return treeStateSchema.parse("state" in at ? at.state : await runScript(["state", at.root], { timeoutMs: STATE_TIMEOUT_MS }));
  } catch {
    return null;
  }
}

async function open(input: QueryInput): Promise<{ map: CodeMap; head: Indexed } | null> {
  const state = await currentState(input.at);
  const map = loadMap(input, state ?? undefined);
  if (!map) return null;
  const stale = state ? state.tree !== map.tree : null;
  return {
    map,
    head: {
      found: true,
      sha: map.commit,
      dirty: map.dirty,
      stale,
      ...(stale === null ? { warning: UNCHECKED_WARNING } : stale ? { warning: STALE_WARNING } : {}),
      ...(map.truncated.length > 0 ? { partial: true as const } : {}),
    },
  };
}

const missing = (): Missing => ({ found: false, note: NO_INDEX });

function chunks<T>(items: readonly T[], chars: number, size = PAGE_SIZE): T[][] {
  const pages: T[][] = [];
  let used = 0;
  for (const item of items) {
    const length = JSON.stringify(item).length + 1;
    const last = pages.at(-1);
    if (!last || last.length >= size || used + length > chars) {
      pages.push([item]);
      used = length;
    } else {
      last.push(item);
      used += length;
    }
  }
  return pages;
}

const pageNumber = (page: number | undefined) => (Number.isInteger(page) && page! > 0 ? page! : 1);

function pageOf<T>(items: readonly T[], page: number | undefined, chars: number): { items: T[] } & Paged {
  const pages = chunks(items, chars);
  const number = pageNumber(page);
  return { items: pages[number - 1] ?? [], page: number, total: items.length, more: number < pages.length };
}

const firstOf = <T>(items: readonly T[], chars: number): T[] => chunks(items, chars, 40)[0] ?? [];

const has = (map: CodeMap, path: string): CodeFile | undefined => (Object.hasOwn(map.files, path) ? map.files[path] : undefined);

function insidePath(path: string, at: CurrentTree | undefined): string {
  const local = isAbsolute(path) && at && "root" in at ? relative(at.root, path).split(sep).join("/") : path;
  return posix.normalize(local).slice(0, 240);
}

interface Definition {
  file: string;
  symbol: CodeSymbol;
}

const qualified = (symbol: CodeSymbol) => (symbol.container ? `${symbol.container}.${symbol.name}` : symbol.name);
const idOf = (file: string, symbol: CodeSymbol) => `${file}#${qualified(symbol)}`;
const hit = ({ file, symbol }: Definition): SymbolHit => ({
  id: idOf(file, symbol),
  name: qualified(symbol),
  kind: symbol.kind,
  signature: symbol.signature,
  file,
  line: symbol.line,
  endLine: symbol.endLine,
  exported: symbol.exported,
});

function allDefinitions(map: CodeMap): Definition[] {
  return Object.entries(map.files).flatMap(([file, entry]) => entry.symbols.map((symbol) => ({ file, symbol })));
}

function definitionsNamed(map: CodeMap, asked: string, file: string | undefined, loose: boolean): Definition[] {
  const hash = asked.indexOf("#");
  const isId = hash > 0 && has(map, asked.slice(0, hash)) !== undefined;
  const name = isId ? asked.slice(hash + 1) : asked;
  const within = isId ? asked.slice(0, hash) : file;
  const pool = allDefinitions(map).filter((definition) => !within || definition.file === within);
  const lower = name.toLowerCase();
  const tiers = [
    (symbol: CodeSymbol) => qualified(symbol) === name,
    (symbol: CodeSymbol) => symbol.name === name,
    (symbol: CodeSymbol) => symbol.name.toLowerCase() === lower || qualified(symbol).toLowerCase() === lower,
    ...(loose ? [(symbol: CodeSymbol) => qualified(symbol).toLowerCase().includes(lower)] : []),
  ];
  for (const matches of tiers) {
    const found = pool.filter((definition) => matches(definition.symbol));
    if (found.length > 0) return found.sort((a, b) => a.symbol.name.length - b.symbol.name.length || a.file.localeCompare(b.file) || a.symbol.line - b.symbol.line);
  }
  return [];
}

type Importers = Map<string, [string, CodeImport][]>;

function importersOf(map: CodeMap): Importers {
  const importers: Importers = new Map();
  for (const [file, entry] of Object.entries(map.files)) {
    for (const item of entry.imports) {
      if (!item.to) continue;
      const list = importers.get(item.to) ?? [];
      list.push([file, item]);
      importers.set(item.to, list);
    }
  }
  return importers;
}

type Match = (name: string, qualifier: string, caller: CodeSymbol | undefined) => Confidence | null;

function references(map: CodeMap, importers: Importers, definition: Definition): Map<string, Match[]> {
  const symbol = definition.symbol.name === "constructor" && definition.symbol.container
    ? { ...definition.symbol, name: definition.symbol.container, container: undefined }
    : definition.symbol;
  const member = symbol.container;
  const matches = new Map<string, Match[]>();
  const add = (file: string, match: Match) => matches.set(file, [...(matches.get(file) ?? []), match]);
  const home = map.files[definition.file]!;

  if (member) {
    add(definition.file, (name, qualifier, caller) => {
      if (name !== symbol.name || qualifier === "") return null;
      return qualifier === member || (qualifier === "this" && caller?.container === member) ? "likely" : "possible";
    });
  } else if (!home.imports.some((item) => !item.reexport && item.names.some(([, local]) => local === symbol.name))) {
    add(definition.file, (name, qualifier) => (name === symbol.name && qualifier === "" ? "likely" : null));
  }

  const published = home.exports.filter((entry) => entry.local === (member ?? symbol.name)).map((entry) => entry.name);
  const waiting: [string, string][] = published.map((name) => [definition.file, name]);
  const seen = new Set(waiting.map(([file, name]) => `${file}\0${name}`));
  while (waiting.length > 0) {
    const [source, exported] = waiting.pop()!;
    for (const [file, item] of importers.get(source) ?? []) {
      for (const [imported, local] of item.names) {
        if (item.reexport) {
          const passedOn = imported === exported ? local : imported === "*" && local === "*" && exported !== "default" ? exported : null;
          if (passedOn === null || seen.has(`${file}\0${passedOn}`)) continue;
          seen.add(`${file}\0${passedOn}`);
          waiting.push([file, passedOn]);
        } else if (imported === exported) {
          add(file, member
            ? (name, qualifier) => (name !== symbol.name || qualifier === "" ? null : qualifier === local ? "likely" : "possible")
            : (name, qualifier) => (name === local && qualifier === "" ? "likely" : null));
        } else if (imported === "*") {
          add(file, member
            ? (name, qualifier) => (name === symbol.name && qualifier !== "" ? "possible" : null)
            : (name, qualifier) => (name !== exported ? null : local === "" ? "possible" : qualifier === local ? "likely" : null));
        }
      }
    }
  }
  return matches;
}

function callersOf(map: CodeMap, importers: Importers, definitions: Definition[], depth: number): { callers: CallerHit[]; capped: boolean } {
  const callers: CallerHit[] = [];
  const seen = new Set(definitions.map((definition) => idOf(definition.file, definition.symbol)));
  let frontier: (Definition & { confidence: Confidence })[] = definitions.map((definition) => ({ ...definition, confidence: "likely" }));
  for (let level = 1; level <= depth && frontier.length > 0; level += 1) {
    const found = new Map<string, CallerHit & { caller?: Definition }>();
    for (const target of frontier) {
      for (const [file, matchers] of references(map, importers, target)) {
        const entry = map.files[file]!;
        for (const [name, qualifier, line, index] of entry.calls) {
          const caller = entry.symbols[index];
          let match: Confidence | null = null;
          for (const matches of matchers) {
            const next = matches(name, qualifier, caller);
            if (next === "likely" || match === null) match = next ?? match;
          }
          if (!match) continue;
          const id = caller ? idOf(file, caller) : `${file}#(module)`;
          if (seen.has(id)) continue;
          const confidence = target.confidence === "possible" ? "possible" : match;
          const before = found.get(id);
          if (before && (before.confidence === "likely" || confidence === "possible")) continue;
          found.set(id, { id, file, symbol: caller ? qualified(caller) : "(module)", line, depth: level, confidence, ...(caller ? { caller: { file, symbol: caller } } : {}) });
        }
      }
    }
    frontier = [];
    for (const { caller, ...result } of [...found.values()].sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line)) {
      if (callers.length >= MAX_CALLERS) return { callers, capped: true };
      seen.add(result.id);
      callers.push(result);
      if (caller) frontier.push({ ...caller, confidence: result.confidence });
    }
  }
  return { callers, capped: false };
}

export async function mapSymbol(input: QueryInput & { name?: string; file?: string }): Promise<SymbolAnswer | Missing> {
  if (!input.name && !input.file) throw new Error("name a symbol or a file");
  const opened = await open(input);
  if (!opened) return missing();
  const { map, head } = opened;
  const file = input.file ? insidePath(input.file, input.at) : undefined;
  if (file !== undefined && !has(map, file)) {
    return { ...head, note: "that file is not in the index, use normal search", matches: [], page: 1, total: 0, more: false };
  }
  const found = input.name
    ? definitionsNamed(map, input.name.slice(0, 500), file, true)
    : has(map, file!)!.symbols.map((symbol) => ({ file: file!, symbol }));
  const { items, ...paged } = pageOf(found.map(hit), input.page, 20_000);
  const answer: SymbolAnswer = { ...head, ...paged, matches: items };
  if (input.name && found.length === 0) answer.note = "no symbol by that name in the index, use normal search";
  if (!input.name) {
    answer.imports = firstOf([...new Set(has(map, file!)!.imports.map((item) => item.to ?? item.spec))], 4_000);
    answer.importedBy = firstOf([...new Set((importersOf(map).get(file!) ?? []).map(([from]) => from))], 4_000);
  }
  return answer;
}

export async function mapCallers(input: QueryInput & { symbol: string; file?: string; depth?: number }): Promise<CallersAnswer | Missing> {
  const opened = await open(input);
  if (!opened) return missing();
  const { map, head } = opened;
  const file = input.file ? insidePath(input.file, input.at) : undefined;
  const definitions = definitionsNamed(map, input.symbol.slice(0, 500), file, false);
  if (definitions.length === 0) {
    return { ...head, note: "no symbol by that name in the index, use normal search", definitions: [], callers: [], page: 1, total: 0, more: false };
  }
  const depth = Math.min(MAX_DEPTH, pageNumber(input.depth));
  const { callers, capped } = callersOf(map, importersOf(map), definitions, depth);
  const { items, ...paged } = pageOf(callers.sort((a, b) => a.depth - b.depth), input.page, 18_000);
  return { ...head, ...paged, definitions: firstOf(definitions.map(hit), 8_000), callers: items, ...(capped ? { capped: true as const } : {}) };
}

const stem = (path: string) => posix.basename(path).split(".")[0]!;

export async function mapImpact(input: QueryInput & { files?: string[]; symbols?: string[] }): Promise<ImpactAnswer | Missing> {
  if (!input.files?.length && !input.symbols?.length) throw new Error("name changed files or symbols");
  const opened = await open(input);
  if (!opened) return missing();
  const { map, head } = opened;
  const importers = importersOf(map);
  const asked = [...new Set((input.files ?? []).slice(0, MAX_ASKED).map((path) => insidePath(path, input.at)))];
  const changed = new Set(asked.filter((path) => has(map, path)));
  const unknown = asked.filter((path) => !has(map, path));
  const distance = new Map<string, number>([...changed].map((path) => [path, 0]));
  const exported = [...changed].flatMap((path) => {
    const entry = has(map, path)!;
    const passedOn = entry.imports.filter((item) => item.reexport).flatMap((item) => item.names.map(([, local]) => local));
    return [...new Set([...entry.exports.map((item) => item.name), ...passedOn])].map((name) => `${path}: ${name}`);
  });

  const callerFiles = new Set<string>();
  for (const symbol of (input.symbols ?? []).slice(0, MAX_ASKED)) {
    const definitions = definitionsNamed(map, symbol.slice(0, 500), undefined, false);
    if (definitions.length === 0) unknown.push(symbol.slice(0, 240));
    for (const definition of definitions) {
      changed.add(definition.file);
      if (definition.symbol.exported) exported.push(`${definition.file}: ${qualified(definition.symbol)}`);
      for (const [from, item] of importers.get(definition.file) ?? []) {
        const top = definition.symbol.container ?? definition.symbol.name;
        if (item.names.some(([imported]) => imported === top)) callerFiles.add(from);
      }
    }
    for (const caller of callersOf(map, importers, definitions, 1).callers) callerFiles.add(caller.file);
  }

  let frontier = [...distance.keys()];
  for (const path of changed) if (!distance.has(path)) distance.set(path, 0);
  let capped = false;
  for (let level = 1; level <= IMPACT_DEPTH; level += 1) {
    const reached = frontier.flatMap((path) => (importers.get(path) ?? []).map(([from]) => from));
    if (level === 1) reached.push(...callerFiles);
    frontier = [];
    for (const from of [...new Set(reached)].sort()) {
      if (distance.has(from)) continue;
      if (distance.size >= MAX_DEPENDENTS) {
        capped = true;
        break;
      }
      distance.set(from, level);
      frontier.push(from);
    }
  }

  const ordered = [...distance].sort(([a, x], [b, y]) => x - y || a.localeCompare(b));
  const stems = new Set([...changed].map(stem));
  const namedAfter = Object.keys(map.files).filter((path) => TEST_FILE.test(path) && stems.has(stem(path))).sort();
  const tests = [...new Set([...namedAfter, ...ordered.map(([path]) => path).filter((path) => TEST_FILE.test(path))])];
  const files = ordered.filter(([path, level]) => level > 0 && !TEST_FILE.test(path)).map(([file, level]) => ({ file, distance: level }));
  const filePage = pageOf(files, input.page, 10_000);
  const testPage = pageOf(tests, input.page, 8_000);
  const allExports = [...new Set(exported)];
  return {
    ...head,
    changed: firstOf([...changed], 3_000),
    unknown: firstOf(unknown, 3_000),
    files: filePage.items,
    totalFiles: files.length,
    exports: firstOf(allExports, 4_000),
    totalExports: allExports.length,
    tests: testPage.items,
    totalTests: tests.length,
    page: filePage.page,
    more: filePage.more || testPage.more,
    ...(capped ? { capped: true as const } : {}),
  };
}
