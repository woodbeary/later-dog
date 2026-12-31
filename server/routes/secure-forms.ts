import type { SecureForms } from "../laterdog/secure-form.ts";
import { PASS, type RouteHandler } from "./table.ts";

export const SECURE_FORM_BODY_BYTES = 16_384;

export interface SecureFormRouteDeps {
  forms: Pick<SecureForms, "submit" | "useSaved" | "dismiss">;
  dismissed?(botId: string, threadId: string, messageId: string): void;
}

export function createSecureFormRoutes(deps: SecureFormRouteDeps): RouteHandler {
  return async ({ req, res, path, method, json, readBody }) => {
    const m = path.match(/^\/api\/bots\/([\w-]+)\/secure-forms\/([\w-]+)\/(submit|dismiss)$/);
    if (!m || method !== "POST") return PASS;
    const body = await readBody(req, SECURE_FORM_BODY_BYTES);
    const threadId = String(body?.threadId ?? "");
    const submitted = m[3] === "dismiss"
      ? deps.forms.dismiss(m[1]!, threadId, m[2]!)
      : typeof body?.login === "string"
        ? deps.forms.useSaved(m[1]!, threadId, m[2]!, { login: body.login, always: body.always === true })
        : deps.forms.submit(m[1]!, threadId, m[2]!, body?.values, {
          save: body?.save === true,
          ...(typeof body?.saveChoice === "boolean" ? { saveChoice: body.saveChoice } : {}),
        });
    if (!submitted.ok) return json(res, submitted.status, { error: submitted.error });
    if (m[3] === "dismiss") deps.dismissed?.(m[1]!, threadId, m[2]!);
    return json(res, 200, { card: submitted.card, ...(submitted.saved === undefined ? {} : { saved: submitted.saved }) });
  };
}
