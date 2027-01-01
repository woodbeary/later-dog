import type { EffortLevel, EngineAccess, ModelCatalog, ModelSelection, ProviderSnapshot } from "./contracts.ts";
import { fitEffort, modelEffortLevels } from "../shared/effort.ts";
import { isIncludedEngine } from "../shared/account-engines.ts";

export interface SelectableInstance {
  instanceId: string;
  driverKind: string;
  snapshot: ProviderSnapshot;
  models: ModelCatalog;
  capabilities?: { effortLevels?: readonly EffortLevel[]; modelVariants?: boolean };
  access?: EngineAccess;
}

export interface DefaultSelectionContext {
  company?: (instanceId: string) => boolean;
  refusal?: (instance: SelectableInstance) => string | undefined;
  resting?: (instance: SelectableInstance, model?: string) => boolean;
}

const claudeFirst = (instances: readonly SelectableInstance[]) =>
  instances.find((instance) => instance.driverKind === "claudeAgent")
    ?? instances.find((instance) => !isIncludedEngine(instance.driverKind))
    ?? instances[0];

const pickFrom = (instances: readonly SelectableInstance[], all: readonly SelectableInstance[], company?: (instanceId: string) => boolean) => {
  const personal = company && all.some((instance) => company(instance.instanceId))
    ? claudeFirst(instances.filter((instance) => !company(instance.instanceId)))
    : undefined;
  return personal ?? claudeFirst(instances);
};

const fitSelection = (instance: SelectableInstance, base: ModelSelection): ModelSelection => {
  const selection = { ...base };
  const offered = instance.capabilities?.effortLevels ?? [];
  const fitted = selection.effort && offered.includes(selection.effort)
    ? fitEffort(modelEffortLevels(offered, instance.models.options.find((model) => model.id === selection.model)), selection.effort)
    : undefined;
  if (fitted) selection.effort = fitted;
  else delete selection.effort;
  return selection;
};

export function signedOut(instance: SelectableInstance): boolean {
  return instance.snapshot.state === "available" && instance.access !== "custom" && instance.snapshot.authenticated === false;
}

export function readyToRun(instance: SelectableInstance, context: DefaultSelectionContext = {}): boolean {
  return instance.snapshot.state === "available" && context.refusal?.(instance) === undefined && !signedOut(instance);
}

export function selectDefaultModelSelection(
  instances: readonly SelectableInstance[],
  preferred?: ModelSelection,
  context: DefaultSelectionContext = {},
): ModelSelection {
  const available = instances.filter((instance) =>
    instance.snapshot.state === "available" && context.refusal?.(instance) === undefined);
  const ready = available.filter((instance) => readyToRun(instance, context));
  const fresh = context.resting ? ready.filter((instance) => !context.resting!(instance, instance.models.default)) : ready;
  if (preferred) {
    const instance = instances.find((candidate) => candidate.instanceId === preferred.instanceId);
    if (
      instance?.snapshot.state !== "available" ||
      instance.snapshot.authenticated === false ||
      context.refusal?.(instance) !== undefined ||
      (preferred.variant !== undefined && !instance.capabilities?.modelVariants) ||
      !(instance.models.default === preferred.model || instance.models.options.some((model) => model.id === preferred.model))
    ) {
      return { instanceId: "", model: "" };
    }
    const selection = fitSelection(instance, preferred);
    if (context.resting?.(instance, selection.model)) {
      const sameDriver = ready.filter((candidate) =>
        candidate.driverKind === instance.driverKind &&
        candidate.instanceId !== instance.instanceId &&
        !context.resting!(candidate, selection.model));
      const sameModel = sameDriver.find((candidate) =>
        candidate.models.default === selection.model || candidate.models.options.some((model) => model.id === selection.model));
      if (sameModel && (selection.variant === undefined || sameModel.capabilities?.modelVariants)) {
        return fitSelection(sameModel, { ...selection, instanceId: sameModel.instanceId });
      }
      const sameFallback = sameDriver[0];
      if (sameFallback) {
        return { instanceId: sameFallback.instanceId, model: sameFallback.models.default };
      }
      const alternate = pickFrom(fresh, instances, context.company);
      if (alternate) {
        return { instanceId: alternate.instanceId, model: alternate.models.default };
      }
    }
    return selection;
  }
  const pick = pickFrom(fresh, instances, context.company)
    ?? pickFrom(ready, instances, context.company)
    ?? claudeFirst(available);
  return { instanceId: pick?.instanceId ?? "", model: pick?.models.default ?? "" };
}

export function withNewBotEffort(
  selection: ModelSelection,
  effort: EffortLevel | undefined,
  offered: readonly EffortLevel[] | undefined,
): ModelSelection {
  if (!effort || selection.effort !== undefined || selection.variant !== undefined || !offered?.includes(effort)) {
    return selection;
  }
  return { ...selection, effort };
}
