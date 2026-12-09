import type { PhonePush } from "./phone-push.ts";

export interface PingReach {
  phones: number;
}

export function pingReach(push: Pick<PhonePush, "pingedPhones">): { pings: PingReach } {
  return { pings: { phones: push.pingedPhones() } };
}
