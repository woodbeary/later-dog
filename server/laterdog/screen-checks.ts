const NEEDS_A_LOOK: ReadonlySet<string> = new Set(["click", "drag", "type_text", "key_press"]);
const LOOKS: ReadonlySet<string> = new Set(["screenshot", "zoom", "page_read", "page_text", "page_open", "page_back"]);
const KEPT_TURNS = 500;

export interface ScreenTurn {
  botId: string;
  inputs: number;
  unseen: number;
}

export function createScreenChecks(ended: (turn: ScreenTurn) => void) {
  const turns = new Map<string, ScreenTurn>();
  return {
    used(threadId: string, botId: string, tool: string, ok: boolean): void {
      const input = NEEDS_A_LOOK.has(tool);
      const turn = turns.get(threadId);
      if (input) {
        const next = turn ?? { botId, inputs: 0, unseen: 0 };
        next.inputs += 1;
        next.unseen += 1;
        if (!turn) {
          turns.set(threadId, next);
          if (turns.size > KEPT_TURNS) turns.delete(turns.keys().next().value!);
        }
      } else if (turn && ok && LOOKS.has(tool)) turn.unseen = 0;
    },
    ended(threadId: string): void {
      const turn = turns.get(threadId);
      if (!turn) return;
      turns.delete(threadId);
      ended(turn);
    },
  };
}
