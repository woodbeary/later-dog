export const SIGN_IN_REST_KIND = "setup";

export const REST_WHYS = ["usage", "signInFailed", "signedOut"] as const;
export type RestWhy = typeof REST_WHYS[number];

const KNOWN: ReadonlySet<unknown> = new Set(REST_WHYS);

export function knownRestWhy(value: unknown): RestWhy | undefined {
  return KNOWN.has(value) ? value as RestWhy : undefined;
}

export function restWhy(rest: { kind?: string; why?: unknown }): RestWhy {
  return knownRestWhy(rest.why) ?? (rest.kind === SIGN_IN_REST_KIND ? "signInFailed" : "usage");
}

export function needsSigningIn(rest: { kind?: string; why?: unknown }): boolean {
  return restWhy(rest) !== "usage";
}
