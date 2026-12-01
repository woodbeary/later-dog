import { describe, expect, it } from "vitest";

import { createVaultSecretRoute, VAULT_SECRET_PATH, type VaultSecretRouteDeps } from "./vault-secret.ts";
import { PASS } from "./table.ts";

type Reply = { status: number; body: Record<string, unknown> };

function route(overrides: Partial<VaultSecretRouteDeps> = {}) {
  const asked: Array<Parameters<VaultSecretRouteDeps["ask"]>[0]> = [];
  const handler = createVaultSecretRoute({
    active: () => true,
    ownerActing: () => true,
    by: () => "Scout",
    list: () => [],
    save: () => ({ replaced: false }),
    ask: (input) => {
      asked.push(input);
      return { text: `asked for ${input.label}` };
    },
    ...overrides,
  });
  const call = async (body: unknown, path = VAULT_SECRET_PATH): Promise<Reply | typeof PASS> => {
    let reply: Reply | undefined;
    const out = await handler({
      res: {},
      path,
      method: "POST",
      json: (_res: unknown, status: number, payload: Record<string, unknown>) => { reply = { status, body: payload }; },
      readBody: async () => body,
      capability: {},
      sender: { id: "bot-scout" },
      threadId: "thread-1",
    } as never);
    return out === PASS ? PASS : reply!;
  };
  return { call, asked };
}

describe("asking the person for a secret through the vault", () => {
  it("passes a named, labelled ask to the card with who asked and where", async () => {
    const { call, asked } = route();
    expect(await call({ action: "ask", name: "STRIPE_SECRET_KEY", label: " Stripe secret key ", reason: "to list last week's charges" })).toEqual({ status: 200, body: { text: "asked for Stripe secret key" } });
    expect(asked).toEqual([{ name: "STRIPE_SECRET_KEY", label: "Stripe secret key", reason: "to list last week's charges", senderId: "bot-scout", threadId: "thread-1" }]);
  });

  it("needs a label and a usable name, and asks nothing without them", async () => {
    const { call, asked } = route();
    const unlabelled = await call({ action: "ask", name: "STRIPE_SECRET_KEY" }) as Reply;
    expect(unlabelled.status).toBe(400);
    expect(String(unlabelled.body.error)).toMatch(/ask needs label/);
    expect((await call({ action: "ask", label: "Stripe secret key" }) as Reply).status).toBe(400);
    expect(asked).toEqual([]);
  });

  it("is only for the owner's own work and says what failed when the card cannot open", async () => {
    expect((await route({ ownerActing: () => false }).call({ action: "ask", name: "K", label: "Key" }) as Reply).status).toBe(403);
    const refused = await route({ ask: () => ({ error: "source conversation does not belong to sender", status: 403 }) }).call({ action: "ask", name: "KEY", label: "Key" }) as Reply;
    expect(refused).toEqual({ status: 403, body: { error: "source conversation does not belong to sender" } });
  });

  it("names every action it takes when the action is unknown", async () => {
    const reply = await route().call({ action: "read", name: "KEY" }) as Reply;
    expect(reply).toEqual({ status: 400, body: { error: "vault_secret takes action ask, generate or list." } });
  });
});
