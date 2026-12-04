export interface NeverAskFeatures {
  neverAskOnFullAccess?: boolean;
}

export function neverAskOn(features: NeverAskFeatures | undefined): boolean {
  return features?.neverAskOnFullAccess === true;
}

export function neverAsks(features: NeverAskFeatures | undefined, fullAccess: boolean): boolean {
  return fullAccess && neverAskOn(features);
}

export function wentAheadNotice(what: string, detail?: string): string {
  const shown = detail?.replace(/\s+/g, " ").trim() ?? "";
  const clipped = shown.length > 200 ? `${shown.slice(0, 200)}…` : shown;
  return `notice: Full access, so it went ahead without asking: ${what}${clipped ? ` (${clipped})` : ""}.`;
}
