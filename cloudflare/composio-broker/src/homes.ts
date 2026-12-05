const ACCOUNT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const TOKEN_HASH = /^[0-9a-f]{64}$/;

export interface HomeInstallation {
  installationId: string;
}

export function homeInstallationId(accountId: string): string {
  return `home_${accountId}`;
}

export function homeComposioUserId(accountId: string): string {
  return `laterdog_home_${accountId.replaceAll("-", "_")}`;
}

export async function installHome(db: D1Database, accountId: string, tokenHash: string, now = Date.now()): Promise<HomeInstallation> {
  if (!ACCOUNT_ID.test(accountId)) throw new Error("invalid account id");
  if (!TOKEN_HASH.test(tokenHash)) throw new Error("invalid token hash");
  const installationId = homeInstallationId(accountId);
  await db.prepare(
    "INSERT INTO installations (id, token_hash, composio_user_id, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?) " +
      "ON CONFLICT(id) DO UPDATE SET token_hash = excluded.token_hash",
  ).bind(installationId, tokenHash, homeComposioUserId(accountId), now, now).run();
  return { installationId };
}
