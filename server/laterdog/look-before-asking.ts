export interface AskedFor {
  label: string;
  name?: string;
  site?: string;
}

export interface ConnectableApp {
  slug: string;
  label: string;
  connected: boolean;
}

export interface FoundFirst {
  app: ConnectableApp | null;
  saved: readonly string[];
}

export const LOOK_PATIENCE_MS = 8_000;

const SHOWN_SAVED = 6;
const SERVICE_WORDS = 3;
const SHORTEST_SERVICE = 3;

const OPENING_WORDS = new Set([
  "sign", "log", "login", "signin", "in", "into", "up", "to", "the", "your", "my", "a", "an", "new",
  "enter", "provide", "add", "save", "paste", "give", "connect", "open",
]);

const SECRET_WORDS = new Set([
  "api", "key", "keys", "token", "tokens", "secret", "secrets", "password", "passcode", "passphrase", "pass",
  "login", "logins", "credential", "credentials", "access", "client", "id", "publishable", "private", "public",
  "auth", "oauth", "bearer", "webhook", "signing", "personal", "pat", "account", "user", "username", "email",
  "pin", "sk", "pk", "live", "test", "restricted", "admin", "deploy", "publish", "read", "write",
]);

const ONE_TIME_WORDS = new Set(["code", "codes", "otp", "verification", "2fa", "mfa", "authenticator", "onetime"]);

const LINKING_WORDS = new Set(["for", "to", "of", "from", "on", "at", "with", "as", "in", "using", "via", "and", "or"]);

const SECOND_LEVEL_SUFFIXES = new Set(["co", "com", "org", "net", "gov", "ac", "edu"]);

function words(text: string): string[] {
  return text.toLowerCase().replace(/one[- ]time/g, "onetime").split(/[^a-z0-9]+/).filter(Boolean);
}

function squashed(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function ends(word: string): boolean {
  return SECRET_WORDS.has(word) || ONE_TIME_WORDS.has(word) || LINKING_WORDS.has(word);
}

function run(list: readonly string[], from: number): string[] {
  const taken: string[] = [];
  for (const word of list.slice(from)) {
    if (ends(word) || taken.length === SERVICE_WORDS) break;
    taken.push(word);
  }
  return taken;
}

function servicePhrase(list: readonly string[]): string[] {
  const start = list.findIndex((word) => !OPENING_WORDS.has(word));
  if (start === -1) return [];
  const leading = run(list, start);
  if (leading.length) return leading;
  const link = list.findIndex((word, index) => index > start && LINKING_WORDS.has(word));
  return link === -1 ? [] : run(list, link + 1);
}

function shortenings(phrase: readonly string[]): string[] {
  return phrase.map((_, index) => phrase.slice(0, phrase.length - index).join(""));
}

function siteName(site: string): string {
  const labels = site.toLowerCase().split(".").filter(Boolean);
  if (labels.length < 2) return "";
  const beforeSuffix = labels.length > 2 && labels.at(-1)!.length === 2 && SECOND_LEVEL_SUFFIXES.has(labels.at(-2)!) ? labels.at(-3)! : labels.at(-2)!;
  return squashed(beforeSuffix);
}

export function asksForOneTimeCode(label: string): boolean {
  return words(label).some((word) => ONE_TIME_WORDS.has(word));
}

export function serviceNames(asked: AskedFor): string[] {
  const lastPart = asked.name?.split("/").filter(Boolean).at(-1) ?? "";
  const names = [
    ...shortenings(servicePhrase(words(asked.label))),
    ...shortenings(servicePhrase(words(lastPart))),
    ...(asked.site ? [siteName(asked.site)] : []),
  ];
  return [...new Set(names)].filter((name) => name.length >= SHORTEST_SERVICE);
}

function wordRuns(list: readonly string[]): Set<string> {
  const runs = new Set<string>();
  list.forEach((_, start) => {
    for (let length = 1; length <= SERVICE_WORDS && start + length <= list.length; length += 1) {
      runs.add(list.slice(start, start + length).join(""));
    }
  });
  return runs;
}

function savedFor(asked: AskedFor, names: readonly string[], saved: readonly string[]): string[] {
  const wanted = asked.name?.toLowerCase();
  return saved.filter((item) => {
    if (wanted && item.toLowerCase() === wanted) return true;
    const runs = wordRuns(words(item));
    return names.some((name) => runs.has(name));
  });
}

function appFor(names: readonly string[], apps: readonly ConnectableApp[]): ConnectableApp | null {
  for (const name of names) {
    const matches = apps.filter((app) => squashed(app.slug) === name || squashed(app.label) === name);
    const match = matches.find((app) => app.connected) ?? matches[0];
    if (match) return match;
  }
  return null;
}

export function foundFirst(asked: AskedFor, saved: readonly string[], apps: readonly ConnectableApp[]): FoundFirst | null {
  if (asksForOneTimeCode(asked.label)) return null;
  const names = serviceNames(asked);
  const app = appFor(names, apps);
  const held = savedFor(asked, names, saved);
  return app || held.length ? { app, saved: held } : null;
}

function listed(items: readonly string[]): string {
  const shown = items.slice(0, SHOWN_SAVED);
  const more = items.length - shown.length;
  return shown.join(", ") + (more > 0 ? ` and ${more} more` : "");
}

export function lookFirstText(found: FoundFirst): string {
  const tries: string[] = [];
  if (found.app?.connected) {
    tries.push(`${found.app.label} is already one of the person's connected apps, so this needs no key or password from them: find its tools with COMPOSIO_SEARCH_TOOLS and run them with COMPOSIO_MULTI_EXECUTE_TOOL.`);
  } else if (found.app) {
    tries.push(`${found.app.label} is an app the person can connect, and then you work in it with no key or password from them: call COMPOSIO_MANAGE_CONNECTIONS with toolkits ["${found.app.slug}"] to show its connect card.`);
  }
  if (found.saved.length) {
    tries.push(`The vault already holds ${listed(found.saved)}. Hand ${found.saved.length === 1 ? "it" : "the one that fits"} to your command by name and see whether the service accepts it.`);
  }
  return `No card was shown, because there is something to try first. ${tries.join(" ")} If that cannot do this job, ask again with tried, saying in a few words what you tried.`;
}

export interface ConnectableCard {
  slug: string;
  label: string;
  noAuth?: boolean;
}

export function connectableApps(
  cards: readonly ConnectableCard[],
  services: Readonly<Record<string, { connected?: boolean } | undefined>>,
  granted?: Readonly<Record<string, unknown>>,
): ConnectableApp[] {
  return cards
    .filter((card) => card.noAuth !== true && (!granted || Object.hasOwn(granted, card.slug)))
    .map((card) => ({ slug: card.slug, label: card.label, connected: services[card.slug]?.connected === true }));
}

export interface LookBeforeAsking {
  asked: AskedFor;
  saved(): readonly string[];
  apps(): Promise<readonly ConnectableApp[]>;
  found?(found: FoundFirst): void;
  patienceMs?: number;
}

export async function lookBeforeAsking(input: LookBeforeAsking): Promise<string | null> {
  if (asksForOneTimeCode(input.asked.label)) return null;
  let giveUp: ReturnType<typeof setTimeout> | undefined;
  const none: readonly ConnectableApp[] = [];
  const apps = await Promise.race([
    input.apps().catch(() => none),
    new Promise<readonly ConnectableApp[]>((resolve) => { giveUp = setTimeout(() => resolve(none), input.patienceMs ?? LOOK_PATIENCE_MS); }),
  ]);
  clearTimeout(giveUp);
  const found = foundFirst(input.asked, input.saved(), apps);
  if (!found) return null;
  input.found?.(found);
  return lookFirstText(found);
}
