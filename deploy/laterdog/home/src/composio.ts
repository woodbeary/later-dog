import { hex, hmacSha256, sha256 } from "./encoding.ts";

export const COMPOSIO_INSTALL_TIMEOUT_MS = 5_000;

export interface ComposioHomes {
  install(accountId: string, tokenHash: string): Promise<{ installationId: string }>;
}

export interface ComposioRoute {
  brokerUrl: string;
  token: string;
  tokenHash: string;
}

export function composioBrokerUrl(value: string | undefined): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) return null;
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

export async function composioRoute(secret: string, accountId: string, brokerUrl: string | undefined): Promise<ComposioRoute | null> {
  const url = composioBrokerUrl(brokerUrl);
  if (!url) return null;
  const token = hex(await hmacSha256(secret, `laterdog-home:composio:${accountId}`));
  return { brokerUrl: url, token, tokenHash: hex(await sha256(token)) };
}

export function composioEnvironment(route: ComposioRoute | null, installedHash: string | undefined): Record<string, string> {
  if (!route || installedHash !== route.tokenHash) return {};
  return { LATERDOG_COMPOSIO_BROKER_URL: route.brokerUrl, LATERDOG_COMPOSIO_BROKER_TOKEN: route.token };
}

export async function installComposioHome(
  homes: ComposioHomes,
  accountId: string,
  route: ComposioRoute,
  timeoutMs = COMPOSIO_INSTALL_TIMEOUT_MS,
): Promise<void> {
  let cancel = () => {};
  const timedOut = new Promise<never>((_, reject) => {
    const timer = setTimeout(() => reject(new Error("the connected-apps service did not answer")), timeoutMs);
    cancel = () => clearTimeout(timer);
  });
  try {
    await Promise.race([homes.install(accountId, route.tokenHash), timedOut]);
  } finally {
    cancel();
  }
}
