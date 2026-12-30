import { RETIRED_FREE_MODELS, STANDING_FREE_MODEL } from "../../shared/free-models.ts";
import type { InstanceConfigMap, ModelSelection } from "../contracts.ts";
import type { AppConfig } from "../config.ts";

export const FREE_ACCOUNT_INSTANCE = "laterdogAi";
export const MERGED_FREE_INSTANCE = "laterdogGrok";
export const MERGED_FREE_INSTANCES: ReadonlyMap<string, string> = new Map([[MERGED_FREE_INSTANCE, FREE_ACCOUNT_INSTANCE]]);

export function onFreeAccount<T extends Pick<ModelSelection, "instanceId">>(selection: T): T;
export function onFreeAccount<T extends Pick<ModelSelection, "instanceId">>(selection: T | undefined): T | undefined;
export function onFreeAccount<T extends Pick<ModelSelection, "instanceId">>(selection: T | undefined): T | undefined {
  if (!selection || (selection.instanceId !== FREE_ACCOUNT_INSTANCE && selection.instanceId !== MERGED_FREE_INSTANCE)) return selection;
  const { model } = selection as T & Partial<ModelSelection>;
  const retired = model !== undefined && RETIRED_FREE_MODELS.has(model);
  if (!retired && selection.instanceId === FREE_ACCOUNT_INSTANCE) return selection;
  const next: T & Partial<ModelSelection> = { ...selection, instanceId: FREE_ACCOUNT_INSTANCE };
  if (retired) {
    next.model = STANDING_FREE_MODEL;
    delete next.effort;
  }
  return next;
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
  if (onFreeAccount(cfg.defaultModelSelection) !== cfg.defaultModelSelection) patch.defaultModelSelection = onFreeAccount(cfg.defaultModelSelection);
  const backup = cfg.automaticRecovery?.backup;
  if (cfg.automaticRecovery && onFreeAccount(backup) !== backup) patch.automaticRecovery = { ...cfg.automaticRecovery, backup: onFreeAccount(backup) };
  const profile = cfg.newBotDefaults?.profile;
  if (cfg.newBotDefaults && profile && onFreeAccount(profile.modelSelection) !== profile.modelSelection) {
    patch.newBotDefaults = { ...cfg.newBotDefaults, profile: { ...profile, modelSelection: onFreeAccount(profile.modelSelection) } };
  }
  return Object.keys(patch).length ? patch : null;
}
