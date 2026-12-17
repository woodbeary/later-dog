const HELD_BACK = /^PreToolUse:\S+ hook error: Not run(?: yet)?: /;

export function heldBack(output: unknown): boolean {
  return typeof output === "string" && HELD_BACK.test(output);
}
