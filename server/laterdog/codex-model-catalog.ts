import { decodeCodexSelection, OFFICIAL_CODEX_PROVIDER } from "../drivers/codex-catalog.ts";

export const CODEX_MODEL_LIST_TRIES = 3;
export const CODEX_MODEL_LIST_ANSWER_MS = 20_000;
const MODEL_LIST_PAGES = 10;

type CodexRequest = (method: string, params: unknown, timeoutMs?: number) => Promise<unknown>;

export interface CodexModelListWait { found: boolean; tries: number; ms: number }

export function codexListedModel(selected: string | null | undefined): string | null {
  const { model, modelProvider } = decodeCodexSelection(selected);
  return model && modelProvider === OFFICIAL_CODEX_PROVIDER ? model : null;
}

async function listsModel(request: CodexRequest, model: string): Promise<boolean> {
  const cursors = new Set<string>();
  let cursor: string | null = null;
  for (let page = 0; page < MODEL_LIST_PAGES; page++) {
    const answer = await request("model/list", { includeHidden: true, ...(cursor ? { cursor } : {}) }, CODEX_MODEL_LIST_ANSWER_MS) as { data?: unknown; nextCursor?: unknown } | null;
    const rows = Array.isArray(answer?.data) ? answer.data as Array<{ id?: unknown; model?: unknown } | null> : [];
    if (rows.some((row) => row?.id === model || row?.model === model)) return true;
    const next = answer?.nextCursor;
    if (typeof next !== "string" || !next || cursors.has(next)) return false;
    cursors.add(next);
    cursor = next;
  }
  return false;
}

export async function codexModelListed(request: CodexRequest, model: string, tries = CODEX_MODEL_LIST_TRIES, now = Date.now): Promise<CodexModelListWait> {
  const began = now();
  for (let attempt = 1; attempt <= tries; attempt++) {
    const listed = await listsModel(request, model).catch(() => false);
    if (listed) return { found: true, tries: attempt, ms: now() - began };
  }
  return { found: false, tries, ms: now() - began };
}

export function codexModelListLine(threadId: string, model: string, wait: CodexModelListWait): string {
  const tries = `${wait.tries} ${wait.tries === 1 ? "try" : "tries"}`;
  return `[engine] Codex for ${threadId} ${wait.found ? "has" : "is missing"} ${model} in its model list after ${tries} (${(wait.ms / 1000).toFixed(1)} s)`;
}

export function codexModelUnlisted(model: string): string {
  return `Codex on this dog's computer could not load the settings for ${model}, so this reply carries every tool in full and may be slower.`;
}
