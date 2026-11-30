export interface RetireClaim { at: number; generation: number }

export interface Claimable { id: string; generation: number; retiring?: RetireClaim }

export function claimRetire(record: Claimable, now = Date.now()): { claim: RetireClaim; resumed: boolean } {
  if (record.retiring) return { claim: record.retiring, resumed: true };
  record.generation += 1;
  record.retiring = { at: now, generation: record.generation };
  return { claim: record.retiring, resumed: false };
}

export function claimLine(id: string, claim: RetireClaim, resumed: boolean): string {
  return resumed
    ? `laterdog computers: ${id} resuming its retirement claimed at ${new Date(claim.at).toISOString()} (desktop links and routes already revoked, generation ${claim.generation})`
    : `laterdog computers: ${id} retire claimed; desktop links and routes revoked (generation ${claim.generation})`;
}
