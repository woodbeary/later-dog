import { homeIdentity, validAccountId, type HomeIdentity } from "./identity.ts";
import { placedObjectById } from "../../../../shared/placement.ts";

export const CLOUD_HOME_CLASS = "CloudHome";
export const EVERY_HOME = "*";

export interface CloudHomeRouting {
  HOME_SECRET: string;
  HOME_HOST_SUFFIX: string;
  CLOUD_HOME_ACCOUNTS?: string;
}

export interface HomeMutations {
  mutateHomeState(stable: string, token: string, request: Request): Promise<Response>;
}

export type CloudHomeOwner = HomeIdentity | typeof EVERY_HOME;

const listedByConfig = new Map<string, Promise<ReadonlyMap<string, HomeIdentity>>>();

export function everyHomeOnCloudHome(value: string | undefined): boolean {
  return (value ?? "").trim() === EVERY_HOME;
}

export function cloudHomeAccounts(value: string | undefined): string[] {
  if (everyHomeOnCloudHome(value)) return [];
  return [...new Set((value ?? "").split(",").map((part) => part.trim()).filter(validAccountId))];
}

export function cloudHomeListed(env: CloudHomeRouting, accountId: string): boolean {
  return everyHomeOnCloudHome(env.CLOUD_HOME_ACCOUNTS) || cloudHomeAccounts(env.CLOUD_HOME_ACCOUNTS).includes(accountId);
}

export function listedCloudHomes(env: CloudHomeRouting): Promise<ReadonlyMap<string, HomeIdentity>> {
  const accounts = cloudHomeAccounts(env.CLOUD_HOME_ACCOUNTS);
  const config = [env.HOME_SECRET, env.HOME_HOST_SUFFIX, ...accounts].join("\n");
  const known = listedByConfig.get(config);
  if (known) return known;
  const computed = Promise.all(accounts.map((accountId) => homeIdentity(env.HOME_SECRET, accountId, env.HOME_HOST_SUFFIX)))
    .then((identities) => new Map(identities.map((identity) => [identity.machineId, identity])));
  listedByConfig.set(config, computed);
  computed.catch(() => listedByConfig.delete(config));
  return computed;
}

export async function cloudHomeOwner(env: CloudHomeRouting, machineId: string): Promise<CloudHomeOwner | null> {
  if (everyHomeOnCloudHome(env.CLOUD_HOME_ACCOUNTS)) return EVERY_HOME;
  return (await listedCloudHomes(env)).get(machineId) ?? null;
}

export function mutationHost(env: Env, className: string, stable: string, containerId: string): HomeMutations {
  if (className === CLOUD_HOME_CLASS) return placedObjectById(env.CLOUD_HOMES, containerId) as unknown as HomeMutations;
  return placedObjectById(stable === containerId ? env.HOMES : env.HOMES_LARGE, containerId) as unknown as HomeMutations;
}
