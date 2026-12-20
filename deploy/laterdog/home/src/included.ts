import { largeHomeAccounts } from "./size.ts";

export const INCLUDED_RENEW_MS = 80 * 24 * 60 * 60_000;

export interface IncludedGrant {
  createdAt: number;
  includedKey?: string;
  includedAt?: number;
  includedHome?: true;
  includedOwner?: true;
}

export interface Granted {
  home: boolean;
  owner: boolean;
}

export function ownerAccount(list: string | undefined, accountId: string): boolean {
  return largeHomeAccounts(list).includes(accountId);
}

export function includedKeyDue(record: IncludedGrant, now: number, owner: boolean): boolean {
  if (!record.includedKey || !record.includedHome) return true;
  if (owner !== (record.includedOwner === true)) return true;
  return now - (record.includedAt ?? record.createdAt) >= INCLUDED_RENEW_MS;
}

export function includedName(machineId: string, hostSuffix: string): string {
  return `${machineId}${hostSuffix}`.toLowerCase();
}

export function grantRequest(claim: string, owner: boolean): { claim: string; owner?: true } {
  return owner ? { claim, owner: true } : { claim };
}

export async function granted(response: Response): Promise<Granted> {
  const answer = (await response.json().catch(() => null)) as { home?: unknown; owner?: unknown } | null;
  return { home: answer?.home === true, owner: answer?.owner === true };
}
