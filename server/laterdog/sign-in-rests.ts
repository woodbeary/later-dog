import type { SignInStatus } from "./account-keeper.ts";

export interface SignInRests {
  signedInAgain(instanceId: string, via?: string): boolean;
  setAside(instanceId: string, failures: number): unknown;
  setAsideNow(instanceId: string): boolean;
}

export function keeperSaw(rests: SignInRests, status: SignInStatus | undefined): void {
  if (!status) return;
  if (status.setAside) {
    rests.setAside(status.instanceId, status.failures);
    return;
  }
  if (status.state === "renewed" || (status.state === "fresh" && rests.setAsideNow(status.instanceId))) {
    rests.signedInAgain(status.instanceId, "account-keeper");
  }
}
