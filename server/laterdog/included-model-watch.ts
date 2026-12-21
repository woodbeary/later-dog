import { trialUsage, type IncludedTrial } from "./included-trial.ts";

export const MODEL_WATCH_EVERY_MS = 24 * 60 * 60 * 1000;
export const MODEL_WATCH_FIRST_MS = 10 * 60 * 1000;
const MODEL_WATCH_TIMEOUT_MS = 20_000;
const MOVE = "free chat goes to Grok until TRIAL_AI_WORKERS_MODEL in deploy/laterdog/computers names a current model";

export interface ModelEntryStatus {
  model?: unknown;
  listed?: unknown;
  retiresOn?: unknown;
}

export interface ModelStatus {
  workers?: ModelEntryStatus;
  models?: ModelEntryStatus[];
  grok?: unknown;
}

export interface ModelWatchDeps {
  account?: () => IncludedTrial | null;
  fetch?: typeof fetch;
  log?: (line: string) => void;
}

export function modelWarnings(status: ModelStatus): string[] {
  const workers = status.workers ?? {};
  const model = typeof workers.model === "string" ? workers.model : "the free model";
  const warnings: string[] = [];
  if (workers.listed === false) warnings.push(`[included-ai] WARNING: ${model} is no longer in Cloudflare's Workers AI catalog; ${MOVE}.`);
  else if (typeof workers.retiresOn === "string" && workers.retiresOn) warnings.push(`[included-ai] WARNING: Cloudflare retires ${model} on ${workers.retiresOn}; move TRIAL_AI_WORKERS_MODEL in deploy/laterdog/computers to a current model before then.`);
  for (const entry of Array.isArray(status.models) ? status.models : []) {
    const id = typeof entry?.model === "string" ? entry.model : "";
    if (!id || id === model) continue;
    if (entry.listed === false) warnings.push(`[included-ai] WARNING: ${id} is no longer in Cloudflare's Workers AI catalog; update deploy/laterdog/computers to a current model.`);
    else if (typeof entry.retiresOn === "string" && entry.retiresOn) warnings.push(`[included-ai] WARNING: Cloudflare retires ${id} on ${entry.retiresOn}; update deploy/laterdog/computers to a current model before then.`);
  }
  if (status.grok === false) warnings.push("[included-ai] WARNING: the free models have no Grok fallback (no XAI_API_KEY on the computers Worker).");
  return warnings;
}

export async function checkIncludedModel(deps: ModelWatchDeps = {}): Promise<string[]> {
  const log = deps.log ?? ((line: string) => console.warn(line));
  const account = (deps.account ?? trialUsage)();
  if (!account) return [];
  let response: Response;
  try {
    response = await (deps.fetch ?? fetch)(`${account.api}/ai/models`, {
      headers: { authorization: `Bearer ${account.token}`, accept: "application/json" },
      signal: AbortSignal.timeout(MODEL_WATCH_TIMEOUT_MS),
    });
  } catch (error) {
    const line = `[included-ai] model check could not reach later.dog's AI service: ${(error as Error).message}`;
    log(line);
    return [line];
  }
  if (!response.ok) {
    const line = `[included-ai] model check answered ${response.status}`;
    log(line);
    return [line];
  }
  let status: ModelStatus;
  try {
    status = (await response.json()) as ModelStatus;
  } catch {
    const line = "[included-ai] model check answered something that is not JSON";
    log(line);
    return [line];
  }
  const warnings = modelWarnings(status);
  if (warnings.length) for (const line of warnings) log(line);
  else if (status.workers?.listed === true) log(`[included-ai] model check: ${String(status.workers.model)} is in the Workers AI catalog with no retirement date`);
  return warnings;
}

export function startIncludedModelWatch(deps: ModelWatchDeps & { firstMs?: number; everyMs?: number } = {}): () => void {
  const run = () => void checkIncludedModel(deps).catch((error) => console.warn(`[included-ai] model check failed: ${(error as Error).message}`));
  let every: ReturnType<typeof setInterval> | undefined;
  const first = setTimeout(() => {
    run();
    every = setInterval(run, deps.everyMs ?? MODEL_WATCH_EVERY_MS);
    every.unref();
  }, deps.firstMs ?? MODEL_WATCH_FIRST_MS);
  first.unref();
  return () => {
    clearTimeout(first);
    if (every) clearInterval(every);
  };
}
