const MACHINE_ONLY = new Set(["node_modules", ".pnpm-store", ".npm"]);

export function machineOnlyFolder(name: string): boolean {
  return MACHINE_ONLY.has(name);
}
