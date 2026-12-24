import { largeHomeAccounts } from "./size.ts";

export interface LiveStatusKeyEnv {
  APNS_ACCOUNTS?: string;
  APNS_KEY?: string;
  APNS_KEY_ID?: string;
  APNS_TEAM_ID?: string;
}

export function liveStatusKey(env: LiveStatusKeyEnv, accountId: string): Record<string, string> {
  const { APNS_KEY: key, APNS_KEY_ID: keyId, APNS_TEAM_ID: teamId } = env;
  if (!key || !keyId || !teamId || !largeHomeAccounts(env.APNS_ACCOUNTS).includes(accountId)) return {};
  return { LATERDOG_APNS_KEY: key, LATERDOG_APNS_KEY_ID: keyId, LATERDOG_APNS_TEAM_ID: teamId };
}
