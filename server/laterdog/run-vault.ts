import type { MaskRunOutput } from "./computer-runs.ts";
import { resolveUses, VAULT_OWNER_ONLY, type VaultItems } from "./vault-commands.ts";
import { maskValues, vaultHandOver, type VaultHandOver } from "./vault-refs.ts";

export const CAPTURE_NEEDS_THE_MAC = 'vault_capture goes with computer "mac". On your cloud computer nothing was run. To keep a value there, save it with vault_secret, or run the command that prints it on the Mac.';
export const CWD_NEEDS_THE_MAC = 'cwd goes with computer "mac". On your cloud computer nothing was run. Pass folder, and subdir for a folder inside it.';

export type RunVault =
  | { ok: false; status: number; error: string }
  | { ok: true; vault?: { names: string[]; handOver: VaultHandOver }; secrets: string[] };

export function prepareRunVault(body: Record<string, unknown>, items: VaultItems | undefined): RunVault {
  if (body.cwd !== undefined) return { ok: false, status: 400, error: CWD_NEEDS_THE_MAC };
  if (body.vault_capture !== undefined) return { ok: false, status: 400, error: CAPTURE_NEEDS_THE_MAC };
  if (body.vault === undefined) return { ok: true, secrets: [] };
  if (!items?.owner) return { ok: false, status: 403, error: VAULT_OWNER_ONLY };
  const resolved = resolveUses(body.vault, items);
  if (!resolved.ok) return resolved;
  if (!resolved.uses.length) return { ok: true, secrets: [] };
  return {
    ok: true,
    vault: { names: [...new Set(resolved.uses.map((use) => use.name))], handOver: vaultHandOver(resolved.uses) },
    secrets: resolved.uses.map((use) => use.value),
  };
}

export function maskRunOutput(secret: (name: string) => string | null): MaskRunOutput {
  return (vaultNames, output) => maskValues(output, vaultNames.flatMap((name) => secret(name) ?? []));
}
