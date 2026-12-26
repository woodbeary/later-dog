export function isRoutinePrompt(message: { role: string; fromRoutine?: boolean; ownersRoutine?: boolean }): boolean {
  return message.role === "user" && (message.fromRoutine === true || message.ownersRoutine === true);
}
