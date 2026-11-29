export interface CommandSend {
  app: string;
  to?: string;
  text?: string;
  unread?: string;
}

const AT_COMMAND = String.raw`(?:^|[;&|(\n]\s*|\$\(\s*|\x60\s*)(?:(?:sudo|env|exec|command|nohup|time)\s+(?:-\S+\s+)*)*(?:[A-Za-z_]\w*=\S*\s+)*`;
const SCRIPT_RUNNER = /\bosascript\b/;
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
  return scriptSend(text) ?? shortcutSend(text) ?? mailSend(text) ?? unreadSend(text);
}

export function commandSendWords(send: CommandSend, command: string): string {
  if (send.to && send.text) return `To ${send.to}\n\n${send.text}`;
  const shown = command.trim().replace(/\s+/g, " ");
  const clipped = shown.length > 200 ? `${shown.slice(0, 200)}…` : shown;
  if (send.unread) return `This ${send.unread}, which later.dog can't read, so it can't tell whether it sends a message from your Mac. It asks first.\n\n${clipped}`;
  const who = send.to ? ` to ${send.to}` : "";
  return `This sends a message${who} from your Mac with ${send.app}. later.dog can't read ${send.to ? "what it says" : "who it goes to or what it says"}, so it asks first.\n\n${clipped}`;
}

const SEGMENT_END = /[;&|\n]|\$\(|`/;
const SYSTEM_PLACES = /^(?:\/usr\/bin|\/bin|\/usr\/sbin|\/sbin|\/usr\/libexec|\/opt\/homebrew\/(?:s?bin|opt)|\/usr\/local\/(?:s?bin|opt)|\/System|\/Library\/Apple)\//;
const INTERPRETERS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish", "python", "python3", "python2", "node", "nodejs", "ruby", "perl", "php", "swift", "deno", "bun", "tsx", "ts-node", "osascript", "Rscript", "lua"]);
const INLINE_FLAGS = new Set(["-c", "-e", "-E", "-r", "-m", "--eval", "--print", "-p", "--command"]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish", "osascript"]);
const SCRIPT_EXTENSION = /\.(?:sh|bash|zsh|fish|py|pyw|js|mjs|cjs|ts|mts|cts|rb|pl|php|swift|lua|r|applescript|scpt|jxa|command|tool)$/i;
const LEADERS = new Set(["sudo", "env", "exec", "command", "nohup", "time", "nice", "caffeinate", "arch", "xcrun", "open"]);
const SCRIPT_FILE = /\.(?:scpt|scptd|applescript|jxa|workflow|shortcut)$/i;
const READ_ONLY_SHORTCUT = /^(?:get|show|list|read|find|check|count|search|look\s?up|what|which|how|view)\b/i;
const DECODER = /\b(?:base64\s+(?:-d|-D|--decode)|base32\s+(?:-d|--decode)|basenc\b[^|;&]*(?:-d|--decode)|xxd\s+(?:-r|-p\s+-r)|uudecode|openssl\s+(?:enc\b[^|;&]*-d|base64\b[^|;&]*-d)|gunzip|zcat|unxz|bunzip2|b64decode|atob\s*\(|fromCharCode|decode\s*\(\s*["']?(?:base64|hex|rot13)|Buffer\.from\([^)]*,\s*["'](?:base64|hex)["']\))/i;
const PIPED_INTO = /\|\s*(?:sudo\s+)?(?:\S*\/)?(?:sh|bash|zsh|dash|ksh|fish|osascript|python[23]?|node|ruby|perl|php)\b(?!\s+-[a-zA-Z]*[ceE]\b)(?!\s+[^\s|;&-])/;
const DYNAMIC_RUN = /<\(|\b(?:exec|eval)\s*\(|\bnew\s+Function\b|\bFunction\s*\(|\b__import__\s*\(|\bcompile\s*\(|\b(?:sh|bash|zsh|dash|ksh|fish|osascript)\s+(?:-[a-zA-Z]+\s+)*(?:-[a-zA-Z]*[ce][a-zA-Z]*)\s+["']?\$/;
const EVAL_WORD = /(?:^|[;&|(\n]\s*)(?:sudo\s+)?eval\s+(.*)/;
const KNOWN_EVAL = /^["']?\$\(\s*(?:\S*\/)?(?:brew\s+shellenv|ssh-agent\b|pyenv\s+(?:init|virtualenv-init)|rbenv\s+init|nodenv\s+init|direnv\s+hook|starship\s+init|fnm\s+env|zoxide\s+init|mise\s+activate|rtx\s+activate|goenv\s+init|jenv\s+init|conda\s+shell\.\w+\s+hook)\b[^`;]*\)["']?\s*$/;
const KNOWN_SOURCE = /(?:^|\/)(?:\.nvm\/nvm\.sh|\.zshrc|\.zshenv|\.zprofile|\.bashrc|\.bash_profile|\.profile|\.cargo\/env|bin\/activate|\.venv\/bin\/activate)$/;

function words(segment: string): string[] {
  return segment.trim().match(/"(?:\\.|[^"\\])*"|'[^']*'|\S+/g) ?? [];
}

function unquote(word: string): string {
  return word.replace(/^(["'])(.*)\1$/s, "$2");
}

function commandWords(segment: string): string[] {
  const all = words(segment).map(unquote);
  let i = 0;
  while (i < all.length && (/^[A-Za-z_]\w*=/.test(all[i]!) || LEADERS.has(all[i]!) || (i > 0 && LEADERS.has(all[i - 1]!) && all[i]!.startsWith("-")))) i++;
  return all.slice(i);
}

function namedFile(word: string): boolean {
  return word.includes("/") && !SYSTEM_PLACES.test(word) && !/(?:^|\/)node_modules\/\.bin\//.test(word);
}

function scriptRun(segment: string): string | null {
  const [name, ...rest] = commandWords(segment);
  if (!name) return null;
  const base = name.split("/").at(-1)!;
  if (SCRIPT_FILE.test(name)) return `runs ${name}`;
  if (name === "source" || name === ".") {
    const file = rest.find((word) => !word.startsWith("-"));
    return file && !KNOWN_SOURCE.test(file) ? `runs the script ${file}` : null;
  }
  if (base === "shortcuts" && rest[0] === "run") {
    const shortcut = rest.slice(1).find((word) => !word.startsWith("-"));
    if (!shortcut) return null;
    if (READ_ONLY_SHORTCUT.test(shortcut) && !rest.some((word) => word === "-i" || word === "--input-path")) return null;
    return `runs the "${shortcut}" shortcut`;
  }
  if (/^shortcuts:\/\/|^x-callback-url:\/\/|^shortcuts:\/\//i.test(name) || rest.some((word) => /^shortcuts:\/\/(?:x-callback-url\/)?run-shortcut/i.test(word))) return "runs a shortcut";
  if (INTERPRETERS.has(base)) {
    if (rest.some((word) => INLINE_FLAGS.has(word) || /^-[a-zA-Z]*[ce]$/.test(word))) return null;
    if (/<<-?\s*["']?\w+/.test(segment)) return null;
    const operands = rest.filter((word) => !word.startsWith("-") && !/^\d/.test(word));
    const operand = SHELLS.has(base) ? operands[0] : operands.find((word) => word.includes("/") || SCRIPT_EXTENSION.test(word));
    if (operand && operand !== "-") return `runs the script ${operand}`;
    if (base === "osascript" && (/<\s*\S/.test(segment) || operand === "-")) return "runs an AppleScript from a file";
    return null;
  }
  if (namedFile(name)) return `runs the script ${name}`;
  return null;
}

function evalsUnknown(command: string): boolean {
  const found = EVAL_WORD.exec(command);
  return found !== null && !KNOWN_EVAL.test(found[1]!.split(/\s*(?:&&|\|\||;)\s*/)[0]!.trim());
}

function unreadSend(command: string): CommandSend | null {
  const runsText = PIPED_INTO.test(command) || DYNAMIC_RUN.test(command) || evalsUnknown(command);
  if (DECODER.test(command) && (runsText || /\$\(|`/.test(command))) return { app: "a decoded command", unread: "runs a command it decodes first" };
  if (runsText) return { app: "a command built while it runs", unread: "runs text it builds or receives as a command" };
  for (const segment of command.split(SEGMENT_END)) {
    const run = scriptRun(segment);
    if (run) return { app: "a script", unread: run };
  }
  return null;
}
