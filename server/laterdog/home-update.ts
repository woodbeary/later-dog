import type { HomeActivity } from "./home-activity.ts";

export const RELEASE_ASKS_EVERY_MS = 3_000;
export const WAITING_ASKS = 4;
export const WAITING_WINDOW_MS = 20_000;
export const RESTART_ASK_LASTS_MS = 45_000;
export const RESTART_HOLDER = "the owner's restart to update";

export interface HomeUpdateView {
  waiting: boolean;
  restarting: boolean;
}

export interface HomeUpdateOptions {
  now?: () => number;
  hold(holder: string, forMs: number): unknown;
  switching?(): boolean;
  log?(line: string): void;
  noted?(event: "asked" | "refused", fields: Record<string, string | number | boolean>): void;
}

export function createHomeUpdate(options: HomeUpdateOptions) {
  const now = options.now ?? Date.now;
  const asks: number[] = [];
  let restartAskedAt: number | null = null;

  const waiting = (): boolean => {
    const at = now();
    while (asks.length && at - asks[0]! > WAITING_WINDOW_MS) asks.shift();
    return asks.length >= WAITING_ASKS;
  };

  const restarting = (): boolean => {
    if (restartAskedAt !== null && now() - restartAskedAt >= RESTART_ASK_LASTS_MS) {
      restartAskedAt = null;
      options.log?.("the restart to update was asked for and nothing restarted this server, so work carries on as before");
    }
    return restartAskedAt !== null;
  };

  return {
    activityAsked(): void {
      asks.push(now());
      if (asks.length > WAITING_ASKS * 4) asks.shift();
    },
    view(): HomeUpdateView {
      return { waiting: waiting(), restarting: restarting() };
    },
    restart(working: number): { ok: true } | { ok: false; why: "nothing-waiting" } {
      if (!waiting()) {
        options.noted?.("refused", { working });
        return { ok: false, why: "nothing-waiting" };
      }
      if (!restarting()) {
        restartAskedAt = now();
        options.hold(RESTART_HOLDER, RESTART_ASK_LASTS_MS);
        options.log?.(`the owner asked to restart to update while ${working} ${working === 1 ? "dog was" : "dogs were"} working; new turns wait for the new server and running ones are picked up again there`);
        options.noted?.("asked", { working });
      }
      return { ok: true };
    },
    restarting,
    answer(real: HomeActivity): HomeActivity {
      return restarting() || options.switching?.() ? { ...real, restartCuts: false } : real;
    },
  };
}

export type HomeUpdate = ReturnType<typeof createHomeUpdate>;
