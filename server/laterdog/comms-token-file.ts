import { createHash } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeFileAtomicIfChanged } from "../atomic.ts";

export const COMMS_TOKEN_ENV = "LATERDOG_COMMS_TOKEN";
export const COMMS_TOKEN_FILE_ENV = "LATERDOG_COMMS_TOKEN_FILE";

export interface TurnCommsToken {
  file: string;
  token: string;
}

export function commsTokenFile(dataDir: string, threadId: string, botId?: string): string {
  const digest = createHash("sha256").update(`${botId ?? ""}\0${threadId}`).digest("hex").slice(0, 24);
  return join(dataDir, "comms-tokens", `${digest}.token`);
}

export const MCP_TOKEN_ENV = "LATERDOG_MCP_TOKEN";
export const MCP_TOKEN_FILE_ENV = "LATERDOG_MCP_TOKEN_FILE";

export function toolTokenFile(dataDir: string, threadId: string, botId: string | undefined, server: string): string {
  const digest = createHash("sha256").update(`${botId ?? ""}\0${threadId}\0${server}`).digest("hex").slice(0, 24);
  return join(dataDir, "comms-tokens", `${digest}.tool-token`);
}

export function tokenByFile<T extends { env?: Record<string, string> }>(server: T, file: string, envKey: string, fileKey: string): { server: T; token: TurnCommsToken | null } {
  const token = server.env?.[envKey];
  if (!token) return { server, token: null };
  const env: Record<string, string> = { ...server.env, [fileKey]: file };
  delete env[envKey];
  return { server: { ...server, env }, token: { file, token } };
}

export function commsTokenByFile<T extends { env?: Record<string, string> }>(server: T, file: string): { server: T; token: TurnCommsToken | null } {
  return tokenByFile(server, file, COMMS_TOKEN_ENV, COMMS_TOKEN_FILE_ENV);
}

export function writeTurnCommsToken(token: TurnCommsToken | null | readonly (TurnCommsToken | null)[]): void {
  if (Array.isArray(token)) { for (const each of token) writeTurnCommsToken(each); return; }
  if (!token || !("file" in token)) return;
  mkdirSync(dirname(token.file), { recursive: true, mode: 0o700 });
  writeFileAtomicIfChanged(token.file, token.token, { mode: 0o600, durable: false });
}

export function commsTokenFromEnv(env: NodeJS.ProcessEnv): () => string {
  return tokenFromEnv(env, COMMS_TOKEN_ENV, COMMS_TOKEN_FILE_ENV);
}

export function tokenFromEnv(env: Record<string, string | undefined>, envKey: string, fileKey: string): () => string {
  const file = env[fileKey];
  if (!file) {
    const token = env[envKey] ?? "";
    return () => token;
  }
  return () => {
    try { return readFileSync(file, "utf8").trim(); } catch { return ""; }
  };
}
