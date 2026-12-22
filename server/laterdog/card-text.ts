import { redactSecretsInText } from "../../shared/redact.ts";

export interface Shown {
  command?: string;
  notes?: string[];
  input?: string;
  fed?: true;
}

export function bothEnds(text: string, head = 140, tail = 60, gap: (left: number) => string = () => "…"): string {
  const safe = redactSecretsInText(text);
  const letters = Array.from(safe);
  if (letters.length <= head + tail) return safe;
  return `${letters.slice(0, head).join("")}${gap(letters.length - head - tail)}${letters.slice(-tail).join("")}`;
}
