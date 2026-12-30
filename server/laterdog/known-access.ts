const SERVICE_NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;
const MOST_SERVICES = 40;
const SHARED_LABELS = new Set(["co", "com", "net", "org", "gov", "edu"]);
const ICLOUD_APP_PASSWORD = /icloud.*app[_.-]?(?:specific[_.-]?)?pass/i;
const APPLE_MAIL_APP_PASSWORD = /apple.*mail.*app[_.-]?(?:specific[_.-]?)?pass/i;
const APPLE_ADDRESS = /^[^\s@]{1,64}@(?:icloud|me|mac)\.com$/i;
const APPLE_MAIL_STEP = [
  /\b(?:icloud|apple)\s+(?:e-?)?mail\b/i,
  /\b(?:icloud|apple\s+(?:account|id))\b.*\b(?:inbox|mailbox|drafts?)\b/i,
  /\b(?:inbox|mailbox|drafts?)\b.*\b(?:icloud|apple\s+(?:account|id))\b/i,
  /\bicloud\b.*\b(?:read|check|send|search)\b.*\be-?mails?\b/i,
];
const MAIL_TALK = /\b(?:e-?mails?|e-?mailed|e-?mailing|gmail|inbox|mailbox|mail|drafts?|reply|replies|respond|write (?:(?:her|him|them) )?back)\b/i;

export const HELD_CARD_MS = 60 * 60_000;

export interface VaultRow {
  site: string;
  kind?: "secret";
  updatedAt?: number | string;
}

export interface VaultHoldings {
  keys: string[];
  sites: string[];
  appleMail?: { item: string; address?: string };
}

function keyService(row: VaultRow): string {
  const first = row.site.split("/")[0] ?? "";
  return (row.site.includes("/") ? first : (first.split("_")[0] ?? "")).toLowerCase();
}

function siteService(row: VaultRow): string {
  const labels = row.site.toLowerCase().split(".");
  const shared = labels.length > 2 && SHARED_LABELS.has(labels.at(-2) ?? "");
  return labels.at(shared ? -3 : -2) ?? labels[0] ?? "";
}

function named(names: string[]): string[] {
  return [...new Set(names.filter((name) => SERVICE_NAME.test(name)))].sort();
}

function newest(rows: readonly VaultRow[], pattern: RegExp): VaultRow | undefined {
  return rows.filter((row) => pattern.test(row.site)).sort((a, b) => String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? "")))[0];
}

export function vaultHoldings(rows: readonly VaultRow[], address?: string): VaultHoldings | undefined {
  const secrets = rows.filter((row) => row.kind === "secret");
  const keys = named(secrets.map(keyService));
  const sites = named(rows.filter((row) => row.kind !== "secret").map(siteService));
  const apple = newest(secrets, ICLOUD_APP_PASSWORD) ?? newest(secrets, APPLE_MAIL_APP_PASSWORD);
  if (!keys.length && !sites.length && !apple) return undefined;
  const mailAddress = address?.trim();
  return {
    keys,
    sites,
    ...(apple ? { appleMail: { item: apple.site, ...(mailAddress && APPLE_ADDRESS.test(mailAddress) ? { address: mailAddress } : {}) } } : {}),
  };
}

function listed(names: string[]): string {
  const more = names.length - MOST_SERVICES;
  return more > 0 ? `${names.slice(0, MOST_SERVICES).join(", ")} and ${more} more` : names.join(", ");
}

function appleMailNote(appleMail: NonNullable<VaultHoldings["appleMail"]>): string {
  const who = appleMail.address ? appleMail.address : "their iCloud address";
  return `Their iCloud Mail already works from your own computer: sign in as ${who} with the vault item ${appleMail.item}, over IMAP (imap.mail.me.com port 993: read, search, save into Drafts) and SMTP (smtp.mail.me.com port 587: send). Keep a reply in its own thread, with no blank line above its first word. For iCloud Mail never ask them to sign in to Apple and never open Mail on their Mac.`;
}

export function holdingsNote(holdings: VaultHoldings | undefined): string {
  if (!holdings) return "";
  const keys = holdings.keys.length ? `The vault already holds keys and passwords for: ${listed(holdings.keys)} (vault_secret action list gives the item names).` : "";
  const sites = holdings.sites.length ? `It holds website sign-ins for: ${listed(holdings.sites)} (their sign-in cards offer them).` : "";
  const use = keys || sites ? "Use what is there before asking them to sign in or paste anything." : "";
  return [keys, sites, use, holdings.appleMail ? appleMailNote(holdings.appleMail) : ""].filter(Boolean).join(" ");
}

export const EMAIL_HABITS = `<email>
Answering a message: write the draft or reply inside that message's thread (the reply action; over IMAP or SMTP set In-Reply-To and References to its Message-ID and keep its subject behind "Re: "), never as a new email.
Start the body with its first word on the very first line, with no blank line above it.
</email>`;

export function emailHabits(conversation: string | undefined): string {
  return MAIL_TALK.test(conversation ?? "") ? EMAIL_HABITS : "";
}

export interface HeldAppleMail {
  first(input: { threadId: string; step: string; holdings: VaultHoldings | undefined }): string | null;
}

export function createHeldAppleMail(options: { now?: () => number; held?: (threadId: string) => void } = {}): HeldAppleMail {
  const now = options.now ?? Date.now;
  const heldAt = new Map<string, number>();
  return {
    first({ threadId, step, holdings }) {
      if (!holdings?.appleMail || !APPLE_MAIL_STEP.some((pattern) => pattern.test(step))) return null;
      const at = now();
      for (const [thread, since] of heldAt) if (at - since >= HELD_CARD_MS) heldAt.delete(thread);
      if (heldAt.has(threadId)) return null;
      heldAt.set(threadId, at);
      options.held?.(threadId);
      return `No card was shown. ${appleMailNote(holdings.appleMail)} Use it with run_on_computer and its vault option. If that sign-in is refused, ask again and the card shows.`;
    },
  };
}
