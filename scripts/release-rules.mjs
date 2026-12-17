import { describePointer } from "./home-pointer.mjs";

export function runningCode(body) {
  const build = body?.cloudHomeBuild ?? null;
  return { refused: Array.isArray(body?.refusedBundles) ? body.refusedBundles : [], pid: typeof body?.pid === "number" ? body.pid : null, bundlePrefix: build?.bundlePrefix ?? null, release: build?.release ?? null, window: build?.window ?? null };
}

export function rollbackPlan(pointer) {
  if (!pointer) throw new Error("there is no pointer, so nothing to roll back");
  if (!("replaces" in pointer)) throw new Error(`${describePointer(pointer)} was written before pointers recorded what they replaced; release the commit you want instead`);
  return pointer.replaces === null ? { remove: true } : { restore: pointer.replaces };
}
