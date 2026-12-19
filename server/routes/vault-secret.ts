import { generateSecret, secretNameProblem, vaultFingerprint, VAULT_CHARSETS, type VaultCharset } from "../laterdog/vault-refs.ts";
import { VAULT_OWNER_ONLY } from "../laterdog/vault-commands.ts";
import type { InternalRouteHandler } from "./internal.ts";
import { PASS } from "./table.ts";

export const VAULT_SECRET_PATH = "/api/internal/vault-secret";

export interface VaultSecretRouteDeps {
  active(capability: unknown): boolean;
  ownerActing(threadId: string): boolean;
  by(senderId: string): string;
  list(): { name: string; createdBy?: string; updatedAt: number }[];
  save(name: string, value: string, by: string): { replaced: boolean };
  ask(input: { name: string; label: string; reason: string; senderId: string; threadId: string }): { text: string } | { error: string; status: number };
  lookFirst?(input: { name: string; label: string; senderId: string; threadId: string }): Promise<string | null>;
  ownSignInFirst?(input: { name: string; label: string; senderId: string; threadId: string; capability: unknown }): string | null;
}

export function createVaultSecretRoute(deps: VaultSecretRouteDeps): InternalRouteHandler {
  return async ({ res, path, method, json, readBody, capability, sender, threadId }) => {
    if (path !== VAULT_SECRET_PATH || method !== "POST") return PASS;
    if (!deps.active(capability)) return json(res, 401, { error: "the internal turn capability has expired" });
    if (!deps.ownerActing(threadId)) return json(res, 403, { error: VAULT_OWNER_ONLY });
    const body = await readBody();
    if (body?.action === "list") {
      const items = deps.list();
      return json(res, 200, { text: items.length
        ? items.map((item) => `${item.name}${item.createdBy ? ` (made by ${item.createdBy})` : ""}, changed ${new Date(item.updatedAt).toISOString().slice(0, 10)}`).join("\n")
        : "No vault items yet. Make one with action generate." });
    }
    if (body?.action === "ask") {
      const problem = secretNameProblem(body.name);
      if (problem) return json(res, 400, { error: problem });
      const label = typeof body.label === "string" ? body.label.trim().slice(0, 80) : "";
      if (!label) return json(res, 400, { error: "ask needs label: what the person is asked for, such as \"Stripe secret key\"." });
      const reason = typeof body.reason === "string" ? body.reason.trim().slice(0, 240) : "";
      const tried = typeof body.tried === "string" ? body.tried.trim() : "";
      const first = tried ? null : await deps.lookFirst?.({ name: body.name as string, label, senderId: sender.id, threadId }) ?? null;
      if (!deps.active(capability)) return json(res, 401, { error: "the internal turn capability has expired" });
      if (first) return json(res, 200, { text: first });
      const signIn = deps.ownSignInFirst?.({ name: body.name as string, label, senderId: sender.id, threadId, capability }) ?? null;
      if (signIn) return json(res, 200, { text: signIn });
      const asked = deps.ask({ name: body.name as string, label, reason, senderId: sender.id, threadId });
      return "error" in asked ? json(res, asked.status, { error: asked.error }) : json(res, 200, { text: asked.text });
    }
    if (body?.action !== "generate") return json(res, 400, { error: "vault_secret takes action ask, generate or list." });
    const problem = secretNameProblem(body.name);
    if (problem) return json(res, 400, { error: problem });
    const length = body.length === undefined ? 40 : Number(body.length);
    if (!Number.isInteger(length) || length < 16 || length > 256) return json(res, 400, { error: "length is 16 to 256 characters." });
    const charset = (body.charset ?? "alnum") as VaultCharset;
    if (!VAULT_CHARSETS.includes(charset)) return json(res, 400, { error: `charset is one of ${VAULT_CHARSETS.join(", ")}.` });
    const value = generateSecret(length, charset);
    try {
      const saved = deps.save(body.name as string, value, deps.by(sender.id));
      return json(res, 200, { text: JSON.stringify({ name: body.name, fingerprint: vaultFingerprint(value), length, charset, replaced: saved.replaced }) });
    } catch (error) {
      return json(res, 409, { error: error instanceof Error ? error.message : String(error) });
    }
  };
}
