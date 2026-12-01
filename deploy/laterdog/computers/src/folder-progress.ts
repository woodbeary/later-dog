const PROGRESS_LINE = /^folder-progress\n/gm;

export function withoutFolderProgress(chunk: Uint8Array): Uint8Array | undefined {
  const text = new TextDecoder().decode(chunk);
  const said = text.replace(PROGRESS_LINE, "");
  if (!said) return undefined;
  return said === text ? chunk : new TextEncoder().encode(said);
}
