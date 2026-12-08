import { useEffect, useState } from "react";
import { endedWell, stateForBot, type DogState, type MascotBotProfile } from "./mascot";

export const FRESH_LOOK_MS = 8_000;

export type Fresh = "finished" | "telling";

export interface DogLook {
  state: DogState;
  fresh: boolean;
}

const IN_A_TURN: ReadonlySet<DogState> = new Set(["thinking", "working", "waiting"]);
const SETTLED: ReadonlySet<DogState> = new Set(["idle", "notifying"]);
const TELLING: ReadonlySet<DogState> = new Set(["alerting", "curious"]);

export function freshChange(before: DogState, after: DogState, endedWell: boolean): Fresh | null {
  if (IN_A_TURN.has(before) && SETTLED.has(after)) return endedWell ? "finished" : null;
  return before !== after && TELLING.has(after) ? "telling" : null;
}

export function dogLook(state: DogState, fresh: Fresh | null, endedWell: boolean): DogLook {
  if (fresh === "finished") return SETTLED.has(state) && endedWell ? { state: "happy", fresh: true } : { state, fresh: false };
  return { state, fresh: fresh === "telling" && TELLING.has(state) };
}

export function useDogLook(state: DogState, endedWell: boolean): DogLook {
  const [seen, setSeen] = useState(state);
  const [fresh, setFresh] = useState<{ kind: Fresh } | null>(null);
  if (seen !== state) {
    setSeen(state);
    const change = freshChange(seen, state, endedWell);
    if (change) setFresh({ kind: change });
    else if (!(fresh?.kind === "finished" && SETTLED.has(state))) setFresh(null);
  }
  useEffect(() => {
    if (!fresh) return;
    const timer = setTimeout(() => setFresh(null), FRESH_LOOK_MS);
    return () => clearTimeout(timer);
  }, [fresh]);
  return dogLook(state, fresh?.kind ?? null, endedWell);
}

export function useBotLook(bot: MascotBotProfile): DogLook {
  return useDogLook(stateForBot(bot), endedWell(bot));
}
