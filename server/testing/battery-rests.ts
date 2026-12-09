export function restingSignedIn(battery: { resting: Record<string, { why?: string }> }): string[] {
  return Object.keys(battery.resting).filter((instanceId) => battery.resting[instanceId].why !== "signedOut");
}
