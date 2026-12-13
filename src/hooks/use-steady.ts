import { useEffect, useState } from "react";
import { ROW_RULES, steadyItem, type RowStep, type Steady, type SteadyRules } from "@/lib/steady-line";
import type { DogRowFacts } from "@/lib/dog-row";
import { BUSY_WORDS } from "@/lib/line-words";

export function useSteady<T>(rules: SteadyRules<T>, raw: T | null, working: T | null): T | null {
  const [steady, setSteady] = useState<Steady<T> | null>(null);
  const [, setRecheck] = useState(0);
  const turn = steadyItem(rules, steady, raw, working, Date.now());
  if (turn.steady !== steady) setSteady(turn.steady);
  const { recheckAt } = turn;
  useEffect(() => {
    if (recheckAt === null) return;
    const timer = setTimeout(() => setRecheck(count => count + 1), Math.max(0, recheckAt - Date.now()));
    return () => clearTimeout(timer);
  }, [recheckAt]);
  return turn.steady?.shown ?? null;
}

const WORKING_ROW: RowStep = { step: BUSY_WORDS.working, doing: null };

export function useSteadyFacts(facts: DogRowFacts): DogRowFacts {
  const shown = useSteady(ROW_RULES, facts.working ? { step: facts.step, doing: facts.doing } : null, WORKING_ROW);
  return shown && facts.working ? { ...facts, step: shown.step, doing: shown.doing } : facts;
}
