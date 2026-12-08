import { readFileSync } from "node:fs";

export function parseJsonLines<T = any>(text: string): T[] {
  const lines = text.split("\n");
  const last = lines.pop() ?? "";
  const rows = lines.filter((line) => line.trim()).map((line) => JSON.parse(line) as T);
  if (!last.trim()) return rows;
  try {
    return [...rows, JSON.parse(last) as T];
  } catch {
    return rows;
  }
}

export function readJsonLines<T = any>(file: string): T[] {
  return parseJsonLines<T>(readFileSync(file, "utf8"));
}
