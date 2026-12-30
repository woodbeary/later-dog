import type { WireMessage } from "../../shared/wire.ts";
import { fromPerson } from "./job-wake.ts";
import type { CutHelper } from "./native-run-store.ts";

export function startedForTheRequest(path: readonly WireMessage[], requestSince: number | undefined): (helper: CutHelper) => boolean {
  if (requestSince === undefined) return () => false;
  const personWroteAt = path.find((message) => message.at >= requestSince && fromPerson(message))?.at ?? Number.POSITIVE_INFINITY;
  return (helper) => helper.startedAt >= requestSince && helper.startedAt < personWroteAt;
}
