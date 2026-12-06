import type { SecureFormCardData } from "../../shared/secure-form.ts";
import { isOpenTakeover, type TakeoverRequestCardData } from "../../shared/takeover.ts";
import type { SecretRequestCardData } from "../../shared/wire.ts";

export interface PersonRequestMessage {
  role: string;
  card?: { takeoverRequest?: Pick<TakeoverRequestCardData, "status" | "step"> };
  secureForm?: Pick<SecureFormCardData, "status" | "title">;
  secret?: Pick<SecretRequestCardData, "label" | "provided" | "dismissed" | "superseded">;
}

export function personRequestOf(message: PersonRequestMessage): string | null {
  const takeover = message.card?.takeoverRequest;
  if (takeover) return isOpenTakeover(takeover.status) ? takeover.step : null;
  const form = message.secureForm;
  if (form) return form.status === "open" ? form.title : null;
  const secret = message.secret;
  if (secret) return secret.provided || secret.dismissed || secret.superseded ? null : secret.label;
  return null;
}

export function openPersonRequest(messages: readonly PersonRequestMessage[]): string | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.role === "user") return undefined;
    const asked = personRequestOf(message);
    if (asked) return asked;
  }
  return undefined;
}
