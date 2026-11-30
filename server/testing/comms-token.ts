import { commsTokenFromEnv } from "../laterdog/comms-token-file.ts";

export function agentsToken(server: { env?: Record<string, string | undefined> } | null | undefined): string {
  return commsTokenFromEnv((server?.env ?? {}) as NodeJS.ProcessEnv)();
}
