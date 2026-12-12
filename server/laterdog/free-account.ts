import type { InstanceConfigMap, ModelSelection } from "../contracts.ts";
import type { AppConfig } from "../config.ts";
import { INCLUDED_AI_INSTANCE } from "./included-ai.ts";

export const MERGED_FREE_INSTANCE = "laterdogGrok";
export const MERGED_FREE_INSTANCES: ReadonlyMap<string, string> = new Map([[MERGED_FREE_INSTANCE, INCLUDED_AI_INSTANCE]]);

export function onFreeAccount<T extends Pick<ModelSelection, "instanceId">>(selection: T): T;
export function onFreeAccount<T extends Pick<ModelSelection, "instanceId">>(selection: T | undefined): T | undefined;
export function onFreeAccount<T extends Pick<ModelSelection, "instanceId">>(selection: T | undefined): T | undefined {
  return selection?.instanceId === MERGED_FREE_INSTANCE ? { ...selection, instanceId: INCLUDED_AI_INSTANCE } : selection;
}

export function withoutMergedFreeAccounts(map: InstanceConfigMap): InstanceConfigMap {
  for (const [id, entry] of Object.entries(map)) {
    if (id === MERGED_FREE_INSTANCE || entry.driver === MERGED_FREE_INSTANCE) delete map[id];
  }
  return map;
}

type SavedChoices = Pick<AppConfig, "defaultModelSelection" | "automaticRecovery" | "newBotDefaults">;

export function freeAccountConfigPatch(cfg: SavedChoices): Partial<SavedChoices> | null {
  const patch: Partial<SavedChoices> = {};
  if (cfg.defaultModelSelection?.instanceId === MERGED_FREE_INSTANCE) patch.defaultModelSelection = onFreeAccount(cfg.defaultModelSelection);
  const backup = cfg.automaticRecovery?.backup;
  if (cfg.automaticRecovery && backup?.instanceId === MERGED_FREE_INSTANCE) patch.automaticRecovery = { ...cfg.automaticRecovery, backup: onFreeAccount(backup) };
  const profile = cfg.newBotDefaults?.profile;
  if (cfg.newBotDefaults && profile?.modelSelection?.instanceId === MERGED_FREE_INSTANCE) {
    patch.newBotDefaults = { ...cfg.newBotDefaults, profile: { ...profile, modelSelection: onFreeAccount(profile.modelSelection) } };
  }
  return Object.keys(patch).length ? patch : null;
}
