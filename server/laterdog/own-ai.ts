import { engineMoveText } from "../computer-engine-removal.ts";
import type { ModelSelection } from "../contracts.ts";
import { readyToRun, type SelectableInstance } from "../default-model-selection.ts";
import { savedTrial } from "./cloud-computers.ts";

export const NO_FREE_AI = "later.dog doesn't include a free model. Sign in to Claude, ChatGPT, Grok or Cursor, or add your own API key, then pick it for this dog.";

export function includedAiWithheld(): boolean {
  const saved = savedTrial();
  return Boolean(saved?.confirmed && (saved.ended || (saved.included && !saved.included.includes("ai"))));
}

let whenRefused = () => {};

export function onIncludedAiRefused(listener: () => void): void {
  whenRefused = listener;
}

export function includedAiRefused(): void {
  whenRefused();
}

export async function untilNotRunning(running: () => boolean, everyMs = 1_000): Promise<void> {
  while (running()) await new Promise<void>((resolve) => { setTimeout(resolve, everyMs).unref?.(); });
}

export function ownEnginePick(pick: ModelSelection, instances: readonly SelectableInstance[], included: readonly string[]): ModelSelection {
  const instance = instances.find((candidate) => candidate.instanceId === pick.instanceId);
  return instance && !included.includes(instance.instanceId) && readyToRun(instance) ? pick : { instanceId: "", model: "" };
}

export const INCLUDED_REREAD_MS = 6 * 60 * 60_000;
export const INCLUDED_RETRY_MS = 5 * 60_000;

export async function keepIncludedCurrent(reread: () => Promise<boolean>, changed: () => Promise<void>): Promise<void> {
  let wait = INCLUDED_REREAD_MS;
  try {
    if (await reread()) await changed();
  } catch {
    wait = INCLUDED_RETRY_MS;
  }
  setTimeout(() => void keepIncludedCurrent(reread, changed), wait).unref?.();
}

export function ownEngineMoveText(move: Parameters<typeof engineMoveText>[0], botName: string, engine: string): string {
  return engineMoveText(move, botName, engine, "later.dog no longer includes a free model.");
}
