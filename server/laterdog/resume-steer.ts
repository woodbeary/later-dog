import type { SteerOutcome } from "../contracts.ts";
import { steerWhileRunning, STEER_RETRY } from "./queued-steer.ts";

export interface RunningTurn {
  steer(onRead: () => void): Promise<SteerOutcome>;
  running(): boolean;
}

export function steerParkedResume<Entry>(
  parked: Map<string, Entry>,
  key: string,
  entry: Entry,
  turn: RunningTurn,
  retry: { attempts: number; delayMs: number } = STEER_RETRY,
): Promise<SteerOutcome> {
  const read = () => {
    if (parked.get(key) === entry) parked.delete(key);
  };
  return steerWhileRunning(() => turn.steer(read), () => turn.running(), retry);
}
