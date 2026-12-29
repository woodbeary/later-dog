export function enginePlaceholder(message: { model?: unknown } | undefined, text: string): boolean {
  return message?.model === "<synthetic>" && text.trim() === "No response requested.";
}
