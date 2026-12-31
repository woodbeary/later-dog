import type { ConfigStatus, InstanceInfo } from "@/state/store";

export function anotherAccountCovers(account: InstanceInfo, threadId: string, battery: ConfigStatus["accountBattery"], instances: readonly InstanceInfo[]): boolean {
  if (!battery) return false;
  const resting = (id: string) => Date.parse(battery.resting?.[id]?.until ?? "") > Date.now();
  const ready = (id: string) => !resting(id) && instances.some((other) => other.instanceId === id && id !== account.instanceId && other.enabled !== false
    && other.snapshot?.state === "available" && other.snapshot.authenticated !== false);
  const routed = battery.routed?.[threadId];
  if (routed && routed.from === account.instanceId && ready(routed.on)) return true;
  const order = battery.order[account.driverKind] ?? [];
  return battery.enabled && order.includes(account.instanceId) && order.some(ready);
}
