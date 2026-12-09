import type { SignInStatus } from "./account-keeper.ts";

export interface SignInRests {
  signedInAgain(instanceId: string, via?: string): boolean;
}

export function keeperSaw(rests: SignInRests, status: SignInStatus | undefined): void {
  if (status?.state === "renewed") rests.signedInAgain(status.instanceId, "account-keeper");
}
