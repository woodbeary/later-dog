export function isRoutinePrompt(message: { role: string; fromRoutine?: boolean; ownersRoutine?: boolean }): boolean {
  return message.role === "user" && (message.fromRoutine === true || message.ownersRoutine === true);
}

export function resendsRoutinePrompt(
  source: { role: string; text?: string; fromRoutine?: boolean; ownersRoutine?: boolean },
  text: string,
): boolean {
  return isRoutinePrompt(source) && source.text?.trim() === text.trim();
}
