export function modelContextWindow(model: string | undefined): number | undefined {
  if (!model) return undefined;
  const id = model.toLowerCase();
  if (/(?:^|[/.])claude-fable-5(?:[-.][12])?$/.test(id) || id === "fable") return 1_000_000;
  if (/(?:^|[/.])claude-(?:(?:opus|sonnet|haiku)-5[-.]5|(?:opus|sonnet)-5[-.]6)$/.test(id)) return 1_000_000;
  if (/claude/.test(id) || /^(opus|sonnet|haiku|fable)\b/.test(id)) return /\[1m\]|-1m\b|1m-context/.test(id) ? 1_000_000 : 200_000;
  if (/^(gpt-5|o[34]\b|codex)/.test(id)) return 272_000;
  if (id.startsWith("gpt-4.1")) return 1_000_000;
  if (/gemini/.test(id)) return 1_000_000;
  if (id === "grok-4.7") return 500_000;
  if (id.startsWith("grok")) return 256_000;
  return undefined;
}
