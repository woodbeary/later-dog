import { execFile } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { z } from "zod";

import type { InternalRouteHandler } from "../routes/internal.ts";
import { PASS } from "../routes/table.ts";
import { snapshotFiles } from "./code-map-store.ts";
import {
  indexRepository, mapCallers, mapImpact, mapSymbol, MAX_ANSWER_CHARS, NO_INDEX,
  type CallersAnswer, type ImpactAnswer, type Indexed, type Missing, type SymbolAnswer, type SymbolHit,
} from "./code-map.ts";

export const CODE_MAP_PATH = "/api/internal/code-map";
export const CODE_MAP_OFF = "The code map is turned off in this workspace.";
export const CODE_MAP_GUEST = "The code map is not available in this conversation: use normal search.";
export const CODE_MAP_OUTSIDE = "There is no folder there that you can read. The code map only reads repositories in your own folders.";
export const NOTHING_LOOKED_UP = "Nothing was looked up, so this does not say what depends on them: use normal search.";
export const PARTIAL_INDEX = "Partial: the index does not hold all of this repository, so some callers or dependents may be missing.";
export const FIRST_INDEX_WAIT_MS = 25_000;

const path = z.string().min(1).max(1_000);
const page = z.number().int().min(1).max(1_000).optional();
const names = z.array(z.string().min(1).max(500)).max(100).optional();

const inputs = {
  cg_symbol: z.object({ name: z.string().min(1).max(500).optional(), file: path.optional(), folder: path.optional(), page })
    .strict().refine((input) => input.name || input.file, "name a symbol or a file"),
  cg_callers: z.object({ symbol: z.string().min(1).max(500), file: path.optional(), depth: z.number().int().min(1).max(4).optional(), folder: path.optional(), page }).strict(),
  cg_impact: z.object({ files: names, symbols: names, folder: path.optional(), page })
    .strict().refine((input) => input.files?.length || input.symbols?.length, "name changed files or symbols"),
};
type Action = keyof typeof inputs;
const isAction = (value: unknown): value is Action => typeof value === "string" && Object.hasOwn(inputs, value);

interface Question {
  name?: string;
  symbol?: string;
  file?: string;
  folder?: string;
  files?: string[];
  symbols?: string[];
  depth?: number;
  page?: number;
}

export interface CodeMapDeps {
  dataDir: string;
  enabled(): boolean;
  active(capability: unknown): boolean;
  guestDriven(threadId: string): boolean;
  owns(botId: string, threadId: string): boolean;
  folders(botId: string, threadId: string): string[];
  firstIndexWaitMs?: number;
}

const inside = (root: string, target: string) => target === root || target.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
const holdsGit = (folder: string) => stat(join(folder, ".git")).then(() => true, () => false);
const real = (file: string) => isAbsolute(file) ? realpath(file).catch(() => file) : Promise.resolve(file);
const realFolder = (folder: string) => realpath(folder).then(async (real) => (await stat(real)).isDirectory() ? real : null).catch(() => null);

export type Located = { repository: string } | { refused: "outside" | "none" };

export async function repositoryFor(asked: string | undefined, folders: readonly string[]): Promise<Located> {
  const working = folders[0];
  if (!working) return { refused: "none" };
  const target = await realFolder(resolve(working, asked ?? "."));
  const roots = (await Promise.all(folders.map((folder) => realFolder(resolve(folder))))).filter((root): root is string => root !== null);
  const root = target === null ? undefined : roots.find((candidate) => inside(candidate, target));
  if (target === null || root === undefined) return { refused: asked === undefined ? "none" : "outside" };
  for (let at = target; inside(root, at); at = dirname(at)) {
    if (await holdsGit(at)) return { repository: at };
    if (at === dirname(at)) break;
  }
  for (let at = dirname(root); ; at = dirname(at)) {
    if (await holdsGit(at)) return { repository: root };
    if (at === dirname(at)) return { refused: "none" };
  }
}

function headCommit(folder: string): Promise<string | null> {
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1" } as NodeJS.ProcessEnv;
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_COMMON_DIR", "GIT_NAMESPACE"]) delete env[name];
  return new Promise((done) => {
    execFile("git", ["-c", "core.fsmonitor=false", "-c", "protocol.allow=never", "rev-parse", "--verify", "-q", "HEAD"],
      { cwd: folder, env, timeout: 10_000 }, (error, stdout) => done(error ? null : stdout.trim() || null));
  });
}

const short = (commit: string) => commit.slice(0, 10);
const list = (label: string, items: readonly string[], total = items.length) =>
  items.length === 0 ? "" : `${label}${total > items.length ? ` (${items.length} of ${total})` : ""}: ${items.join(", ")}`;
const hitLine = (hit: SymbolHit) =>
  `${hit.file}:${hit.line}-${hit.endLine} ${hit.kind}${hit.exported ? " exported" : ""} ${hit.name} | ${hit.signature}`;

function exportLine(entries: readonly string[], total: number): string {
  if (entries.length === 0) return "";
  const byFile = new Map<string, string[]>();
  for (const entry of entries) {
    const at = entry.indexOf(": ");
    const file = entry.slice(0, at);
    byFile.set(file, [...(byFile.get(file) ?? []), entry.slice(at + 2)]);
  }
  const shown = [...byFile].map(([file, exported]) => `${file}: ${exported.join(", ")}`).join("; ");
  return `Exports touched${total > entries.length ? ` (${entries.length} of ${total})` : ""}: ${shown}`;
}

function symbolLines(answer: SymbolAnswer): string[] {
  return [
    ...answer.matches.map(hitLine),
    list("Imports", answer.imports ?? [], answer.totalImports),
    list("Imported by", answer.importedBy ?? [], answer.totalImportedBy),
    answer.more ? `Page ${answer.page}; ${answer.total} matches in all. Ask for page ${answer.page + 1} for more.` : "",
  ];
}

function callerLines(answer: CallersAnswer): string[] {
  return [
    ...answer.definitions.map((hit) => `Defined: ${hitLine(hit)}`),
    answer.totalDefinitions === 0 ? "" : answer.total === 0 ? "No callers found in the index." : `Callers (${answer.total}):`,
    ...answer.callers.map((caller) => `${caller.file}:${caller.line} ${caller.symbol} [depth ${caller.depth}, ${caller.confidence}]`),
    answer.capped ? "The caller list is cut short." : "",
    answer.more ? `Page ${answer.page}. Ask for page ${answer.page + 1} for more.` : "",
  ];
}

function impactLines(answer: ImpactAnswer): string[] {
  return [
    list("Changed", answer.changed, answer.totalChanged),
    list("Not in the index", answer.unknown, answer.totalUnknown),
    list("Files that depend on them (distance)", answer.files.map((entry) => `${entry.file} (${entry.distance})`), answer.totalFiles),
    exportLine(answer.exports, answer.totalExports),
    list("Tests to run", answer.tests, answer.totalTests),
    answer.totalChanged === 0 ? NOTHING_LOOKED_UP
      : answer.totalFiles === 0 && answer.totalTests === 0 && !answer.capped ? "Nothing else in the index depends on them." : "",
    answer.more ? `Page ${answer.page}. Ask for page ${answer.page + 1} for more.` : "",
  ];
}

function rendered(repository: string, answer: Indexed, warnings: string[], body: string[]): string {
  const at = answer.sha ? short(answer.sha) : "no commit";
  const text = [
    `Code map of ${repository} at ${at}${answer.dirty ? " with uncommitted changes" : ""}. Paths are from that folder.`,
    ...warnings.map((warning) => `Warning: ${warning}.`),
    answer.partial ? PARTIAL_INDEX : "",
    answer.note ?? "",
    ...body,
  ].filter(Boolean).join("\n");
  return text.length > MAX_ANSWER_CHARS ? `${text.slice(0, MAX_ANSWER_CHARS)}\n…cut short.` : text;
}

export function installCodeMap(deps: CodeMapDeps) {
  const indexing = new Map<string, Promise<boolean>>();
  const refresh = (repository: string): Promise<boolean> => {
    let run = indexing.get(repository);
    if (!run) {
      run = indexRepository({ home: deps.dataDir, repository, root: repository, exact: true })
        .then(() => true, () => false)
        .finally(() => indexing.delete(repository));
      indexing.set(repository, run);
    }
    return run;
  };
  const settled = () => Promise.all(indexing.values()).then(() => undefined);

  const indexed = async (repository: string): Promise<"ready" | "building" | "failed"> => {
    if (snapshotFiles({ home: deps.dataDir, repository }).length > 0) return "ready";
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<null>((done) => { timer = setTimeout(done, deps.firstIndexWaitMs ?? FIRST_INDEX_WAIT_MS, null); });
    const ran = await Promise.race([refresh(repository), late]);
    clearTimeout(timer);
    return ran === null ? "building" : ran ? "ready" : "failed";
  };

  async function query(action: Action, question: Question, repository: string): Promise<{ answer: Indexed | Missing; body: string[] }> {
    const ref = { home: deps.dataDir, repository, at: { root: repository }, page: question.page };
    if (action === "cg_symbol") {
      const answer = await mapSymbol({ ...ref, name: question.name, file: question.file });
      return { answer, body: answer.found ? symbolLines(answer) : [] };
    }
    if (action === "cg_callers") {
      const answer = await mapCallers({ ...ref, symbol: question.symbol!, file: question.file, depth: question.depth });
      return { answer, body: answer.found ? callerLines(answer) : [] };
    }
    const answer = await mapImpact({ ...ref, files: question.files, symbols: question.symbols });
    return { answer, body: answer.found ? impactLines(answer) : [] };
  }

  async function answered(action: Action, asked: Question, folders: string[]): Promise<{ status: number; text?: string; error?: string }> {
    const question = { ...asked, file: asked.file && await real(asked.file), files: asked.files && await Promise.all(asked.files.map(real)) };
    const nearFile = question.file && isAbsolute(question.file) ? dirname(question.file) : undefined;
    const located = await repositoryFor(question.folder ?? nearFile, folders);
    if ("refused" in located) {
      return located.refused === "outside"
        ? { status: 403, error: CODE_MAP_OUTSIDE }
        : { status: 200, text: `${NO_INDEX}. There is no repository there; pass folder with the path of one in your folders.` };
    }
    const { repository } = located;
    const ready = await indexed(repository);
    if (ready === "building") return { status: 200, text: `${NO_INDEX} for now: the index is still being built. Ask again in a minute.` };
    if (ready === "failed") return { status: 200, text: `${NO_INDEX}. This repository could not be indexed.` };
    const { answer, body } = await query(action, question, repository);
    if (!answer.found) {
      void refresh(repository);
      return { status: 200, text: answer.note };
    }
    const head = await headCommit(repository);
    const moved = Boolean(head && answer.sha && head !== answer.sha);
    const behind = moved || Boolean(answer.stale);
    if (behind) void refresh(repository);
    const warnings = [
      moved ? `the repository is now at commit ${short(head!)}, and this index is from ${short(answer.sha!)}` : "",
      answer.warning ?? "",
      behind ? "the index is being brought up to date, so ask again shortly for current lines" : "",
    ].filter(Boolean);
    return { status: 200, text: rendered(repository, answer, warnings, body) };
  }

  const route: InternalRouteHandler = async ({ res, path: at, method, json, sender, threadId, capability, readBody }) => {
    if (method !== "POST" || at !== CODE_MAP_PATH) return PASS;
    if (!deps.enabled()) return json(res, 403, { error: CODE_MAP_OFF });
    if (!deps.owns(sender.id, threadId)) return json(res, 403, { error: "source conversation does not belong to sender" });
    if (deps.guestDriven(threadId)) return json(res, 403, { error: CODE_MAP_GUEST });
    const body = await readBody();
    if (!deps.active(capability)) return json(res, 401, { error: "this turn is over" });
    const action: unknown = body?.action;
    if (!isAction(action)) return json(res, 400, { error: "Use cg_symbol, cg_callers or cg_impact." });
    const parsed = inputs[action].safeParse(body.input ?? {});
    if (!parsed.success) {
      const problem = parsed.error.issues[0]!;
      return json(res, 400, { error: `Check the request: ${problem.path.length ? `${problem.path.join(".")}: ` : ""}${problem.message}` });
    }
    const answer = await answered(action, parsed.data as Question, deps.folders(sender.id, threadId));
    return json(res, answer.status, answer.error ? { error: answer.error } : { text: answer.text });
  };

  return { route, settled };
}
