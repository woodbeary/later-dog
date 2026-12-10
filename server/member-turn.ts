import { modelHasFastMode } from "../shared/fast-mode.ts";
import { isModelVariant, type EffortLevel, type ModelSelection } from "./contracts.ts";

export function assertModelVariantSupported(
  selection: Pick<ModelSelection, "variant" | "effort">,
  capabilities: { modelVariants?: boolean },
): void {
  if (selection.variant !== undefined &&
      (!isModelVariant(selection.variant) || !capabilities.modelVariants || selection.effort !== undefined)) {
    throw Object.assign(
      new Error("the saved model variant cannot be applied by this engine — choose a variant in model settings"),
      { status: 409, code: "unsupported_model_variant" },
    );
  }
}

export function selectionRunsFast(selection: Pick<ModelSelection, "model" | "fast">): boolean {
  return selection.fast === true && modelHasFastMode(selection.model);
}

export function memberTurnSelection(selection: ModelSelection): {
  model: string;
  effort?: EffortLevel;
  variant?: string;
  fast?: boolean;
} {
  return {
    model: selection.model,
    ...(selection.effort ? { effort: selection.effort } : {}),
    ...(selection.variant !== undefined ? { variant: selection.variant } : {}),
    ...(selectionRunsFast(selection) ? { fast: true } : {}),
  };
}
