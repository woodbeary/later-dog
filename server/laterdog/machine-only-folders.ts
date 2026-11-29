const MACHINE_ONLY: Readonly<Record<string, ReadonlySet<string>>> = {
  workspace: new Set(["node_modules", ".pnpm-store", ".npm"]),
  "session-extra": new Set(["tool-results"]),
  providerSessions: new Set(["tool-results"]),
};

export function machineOnlyFolder(rootId: string, name: string): boolean {
  return MACHINE_ONLY[rootId]?.has(name) ?? false;
}
