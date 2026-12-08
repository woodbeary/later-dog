export type FolderPhases = Record<string, number>;
export type FolderSyncOptions = { signal?: AbortSignal; onProgress?: () => void };

export const FOLDER_PHASE_ORDER = ["lock", "manifest", "visit", "upload", "publish", "apply"] as const;

export function folderPhases(value: unknown): FolderPhases | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const phases: FolderPhases = {};
  for (const [name, ms] of Object.entries(value)) {
    if (/^[a-z]{1,24}$/.test(name) && typeof ms === "number" && Number.isFinite(ms) && ms >= 0) phases[name] = ms;
  }
  return Object.keys(phases).length ? phases : undefined;
}

export function addedPhases(all: readonly (FolderPhases | undefined | void)[]): FolderPhases | undefined {
  let sum: FolderPhases | undefined;
  for (const phases of all) {
    if (!phases) continue;
    sum ??= {};
    for (const [name, ms] of Object.entries(phases)) sum[name] = (sum[name] ?? 0) + ms;
  }
  return sum;
}

export function describePhases(phases: FolderPhases | undefined): string {
  if (!phases) return "";
  const known: readonly string[] = FOLDER_PHASE_ORDER;
  const names = [...known.filter(name => name in phases), ...Object.keys(phases).filter(name => !known.includes(name)).sort()];
  return ` (${names.map(name => `${name} ${(phases[name]! / 1000).toFixed(1)}`).join(", ")})`;
}
