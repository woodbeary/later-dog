import type { InstanceInfo } from "@/state/store";
import { modelHasFastMode } from "../../shared/fast-mode";

export function fastModeFits(instance: InstanceInfo | undefined, model: string): boolean {
  return instance?.capabilities?.fastMode === true && modelHasFastMode(model);
}
