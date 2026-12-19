import { asksForOneTimeCode } from "./look-before-asking.ts";

export type AskKind = "sign-in" | "key";

export interface VaultAsk {
  name: string;
  label: string;
}

export const POINTED_FOR_MS = 60 * 60_000;

const SIGN_IN_WORDS = new Set(["password", "passcode", "email", "username", "login", "logins", "credential", "credentials"]);
const KEY_WORDS = new Set(["key", "keys", "token", "tokens", "pat"]);
const NO_SIGN_IN_PAGE = new Set([
  "database", "db", "postgres", "postgresql", "mysql", "mongo", "mongodb", "redis", "ssh", "smtp", "imap", "wifi",
  "sudo", "root", "router", "disk", "encryption", "signing", "webhook", "license", "licence", "serial",
]);

function words(text: string): string[] {
  return text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

export function askKind(asked: VaultAsk): AskKind | null {
  if (asksForOneTimeCode(asked.label)) return null;
  const said = words(`${asked.label} ${asked.name.split("/").filter(Boolean).at(-1) ?? ""}`);
  if (said.some((word) => NO_SIGN_IN_PAGE.has(word))) return null;
  if (said.some((word) => SIGN_IN_WORDS.has(word))) return "sign-in";
  return said.some((word) => KEY_WORDS.has(word)) ? "key" : null;
}

export function ownSignInText(kind: AskKind, asked: VaultAsk): string {
  const askAgain = "or the person asked to type it into the vault, ask again and the card shows.";
  if (kind === "sign-in") {
    return `No card was shown. A vault card is a plain text box, and the ${asked.label} belongs on the service's own sign-in page: open that page in your computer's browser and call request_secure_form for its fields, so the person signs in on the page and you carry on signed in. If this is not a website sign-in, ${askAgain}`;
  }
  return `No card was shown, because you can make the ${asked.label} yourself: sign in to the service in your computer's browser (request_secure_form puts its sign-in page in front of the person when you are signed out), create it in the service's settings, and keep it as ${asked.name} with vault_capture on the command that prints it. If the service has no page for that, ${askAgain}`;
}

export interface OwnSignInFirst {
  first(input: VaultAsk & { threadId: string; ownBrowser: boolean }): string | null;
}

export function createOwnSignInFirst(options: { now?: () => number; pointed?: (kind: AskKind, input: VaultAsk & { threadId: string }) => void } = {}): OwnSignInFirst {
  const now = options.now ?? Date.now;
  const pointedAt = new Map<string, number>();
  return {
    first(input) {
      if (!input.ownBrowser) return null;
      const kind = askKind(input);
      if (!kind) return null;
      const at = now();
      for (const [asked, since] of pointedAt) if (at - since >= POINTED_FOR_MS) pointedAt.delete(asked);
      const asked = `${input.threadId}\n${input.name.toLowerCase()}`;
      if (pointedAt.has(asked)) return null;
      pointedAt.set(asked, at);
      options.pointed?.(kind, input);
      return ownSignInText(kind, input);
    },
  };
}
