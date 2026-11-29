export interface CommandSend {
  app: string;
  to?: string;
  text?: string;
}

const AT_COMMAND = String.raw`(?:^|[;&|(\n]\s*|\$\(\s*|\x60\s*)(?:(?:sudo|env|exec|command|nohup|time)\s+(?:-\S+\s+)*)*(?:[A-Za-z_]\w*=\S*\s+)*`;
const SCRIPT_RUNNER = new RegExp(AT_COMMAND + String.raw`(?:/usr/bin/)?osascript\b`);
const MESSAGING_APP = /\b(?:application|app|Application)\s*(?:id\s*)?\(?\s*\\?["'](Messages|Mail|com\.apple\.(?:MobileSMS|mail|iChat))\\?["']/i;
const SEND_VERB = /\bsend\b|\.send\s*\(/i;
const MAIL_COMMAND = new RegExp(AT_COMMAND + String.raw`(?:/usr/(?:s?bin|lib)/)?(sendmail|mailx|mail|msmtp|mutt)(?=\s|$)`);
const SENDS_SHORTCUT = new RegExp(AT_COMMAND + String.raw`shortcuts\s+run\s+(["'])([^"']*\b(?:send|text|message|messages|mail|email|imessage|sms)\b[^"']*)\1`, "i");
const RECIPIENT = /\b(?:buddy|participant|recipient|to\s+recipient)\s+["']([^"']+)["']|address\s*:\s*["']([^"']+)["']|(?:buddies|participants)\s*\[\s*["']([^"']+)["']\s*\]|(?:buddies|participants)\.byName\(\s*["']([^"']+)["']\s*\)/i;
const APPLESCRIPT_TEXT = /\bsend\s+["']((?:\\.|[^"'\\])*)["']\s+to\b|\bcontent\s*:\s*["']((?:\\.|[^"'\\])*)["']|\.send\(\s*["']((?:\\.|[^"'\\])*)["']/i;
const MAIL_FLAG_VALUES = new Set(["-s", "-c", "-b", "-r", "-a", "-f", "-S", "-F", "-C"]);

const app = (raw: string) => (/mail/i.test(raw) ? "Mail" : "Messages");

function firstGroup(match: RegExpExecArray | null): string | undefined {
  return match?.slice(1).find((group) => group !== undefined)?.replace(/\\(["'\\])/g, "$1");
}

function scriptSend(command: string): CommandSend | null {
  if (!SCRIPT_RUNNER.test(command)) return null;
  const target = MESSAGING_APP.exec(command);
  if (!target || !SEND_VERB.test(command)) return null;
  const to = firstGroup(RECIPIENT.exec(command));
  const text = firstGroup(APPLESCRIPT_TEXT.exec(command));
  return { app: app(target[1]!), ...(to ? { to } : {}), ...(text ? { text } : {}) };
}

function mailRecipients(after: string): string | undefined {
  const words = after.split(/[;&|)]/)[0]!.trim().split(/\s+/).filter(Boolean);
  const people: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const word = words[i]!;
    if (MAIL_FLAG_VALUES.has(word)) {
      i++;
      continue;
    }
    if (word.startsWith("-") || word.startsWith("<") || word.startsWith(">")) continue;
    if (/^["']/.test(word)) continue;
    if (/@|^\+?\d[\d\s-]{5,}$/.test(word)) people.push(word);
  }
  return people.length ? people.join(", ") : undefined;
}

function mailSend(command: string): CommandSend | null {
  const found = MAIL_COMMAND.exec(command);
  if (!found) return null;
  const after = command.slice(found.index + found[0].length);
  if (/^\s*(?:--help|-h|--version|-V)\b/.test(after)) return null;
  const to = mailRecipients(after);
  const before = command.slice(0, found.index + 1);
  const piped = /\b(?:echo|printf)\s+(["'])(.*?)\1\s*\|$/.exec(before.trimEnd())?.[2];
  return { app: found[1]!, ...(to ? { to } : {}), ...(piped ? { text: piped } : {}) };
}

function shortcutSend(command: string): CommandSend | null {
  const found = SENDS_SHORTCUT.exec(command);
  return found ? { app: `the "${found[2]}" shortcut` } : null;
}

export function commandSends(command: string | undefined): CommandSend | null {
  const text = (command ?? "").trim();
  if (!text) return null;
  return scriptSend(text) ?? shortcutSend(text) ?? mailSend(text);
}

export function commandSendWords(send: CommandSend, command: string): string {
  if (send.to && send.text) return `To ${send.to}\n\n${send.text}`;
  const shown = command.trim().replace(/\s+/g, " ");
  const clipped = shown.length > 200 ? `${shown.slice(0, 200)}…` : shown;
  const who = send.to ? ` to ${send.to}` : "";
  return `This sends a message${who} from your Mac with ${send.app}. later.dog can't read ${send.to ? "what it says" : "who it goes to or what it says"}, so it asks first.\n\n${clipped}`;
}
