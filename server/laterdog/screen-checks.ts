import type { ScreenSeen } from "./screen-input.ts";

const NEEDS_A_LOOK: ReadonlySet<string> = new Set(["click", "drag", "type_text", "key_press"]);
const LOOKS: ReadonlySet<string> = new Set(["screenshot", "zoom", "page_read", "page_text", "page_open", "page_back"]);
const KEPT_TURNS = 500;

export interface ScreenTurn {
  botId: string;
  inputs: number;
  unseen: number;
  observed?: number;
  told?: number;
}

export function createScreenChecks(ended: (turn: ScreenTurn) => void) {
  const turns = new Map<string, ScreenTurn>();
  return {
    used(threadId: string, botId: string, tool: string, ok: boolean, seen?: ScreenSeen): void {
      const input = NEEDS_A_LOOK.has(tool);
      let turn = turns.get(threadId);
      if (input) {
        if (!turn) {
          turn = { botId, inputs: 0, unseen: 0 };
          turns.set(threadId, turn);
          if (turns.size > KEPT_TURNS) turns.delete(turns.keys().next().value!);
        }
        turn.inputs += 1;
        turn.unseen += 1;
      }
      if (!turn) return;
      if (seen === "picture") {
        turn.observed = (turn.observed ?? 0) + 1;
        turn.unseen = 0;
      } else if (seen === "words") turn.told = (turn.told ?? 0) + 1;
      else if (!input && ok && LOOKS.has(tool)) turn.unseen = 0;
    },
    ended(threadId: string): void {
      const turn = turns.get(threadId);
      if (!turn) return;
      turns.delete(threadId);
      ended(turn);
    },
  };
}
