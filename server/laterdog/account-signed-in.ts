import type { ProviderSnapshot } from "../contracts.ts";
import { signedInReading } from "./account-battery.ts";

export interface SignInReadings {
  snapshot?: ProviderSnapshot;
  refreshFoundSignedOut: boolean;
  keeperFoundSignedOut: boolean;
}

export function accountSignedIn(readings: SignInReadings): { signedIn?: boolean } {
  if (readings.refreshFoundSignedOut || readings.keeperFoundSignedOut) return { signedIn: false };
  return readings.snapshot ? signedInReading(readings.snapshot) : {};
}

export function withSignInReading<T extends { snapshot: ProviderSnapshot }>(instance: T, readings: Omit<SignInReadings, "snapshot">): T {
  if (accountSignedIn(readings).signedIn !== false || instance.snapshot.authenticated === false) return instance;
  return { ...instance, snapshot: { ...instance.snapshot, authenticated: false } };
}
