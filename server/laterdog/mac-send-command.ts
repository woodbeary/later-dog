import { redactSecretsInText } from "../../shared/redact.ts";
import type { Shown } from "./card-text.ts";
import { codeReach, scriptReach, type CodeLanguage } from "./inline-code.ts";
import { readShell, type ShellCommand, type ShellScript, type ShellWord } from "./shell-words.ts";

export interface CommandSend {
  app: string;
  to?: string;
  text?: string;
  unread?: string;
  reaches?: string;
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
  return sendsIn((command ?? "").trim(), 0);
}

export function inputSends(command: string | undefined): CommandSend | null {
  return takesInputAsCode((command ?? "").trim(), 0) ? { app: "a program", unread: "hands a vault item to a program that may run it" } : null;
}

export function typedSends(input: string | undefined): CommandSend | null {
  const typed = (input ?? "").trim();
  if (!typed) return null;
  const mail = typed.split("\n").map((line) => ({ line, send: mailSend(line) })).find(({ line, send }) => send && (send.to || TYPED_MAIL_EVIDENCE.test(line)));
  return scriptSend(`osascript\n${typed}`)
    ?? mail?.send
    ?? shortcutSend(typed)
    ?? (PYTHON_MAILS.test(typed) ? { app: "Mail" } : null);
}

const scriptText = (name: string) => String.raw`"(?<${name}>(?:[^"\\]|\\["\\])*)"`;
const ONE_SEND = String.raw`send ${scriptText("text")} to (?:buddy|participant) ${scriptText("to")}`;
const TELL_MESSAGES = String.raw`tell application "Messages"`;
const ONE_SEND_SCRIPTS = [
  String.raw`^\s*${TELL_MESSAGES} to ${ONE_SEND}\s*$`,
  String.raw`^\s*${TELL_MESSAGES}[ \t]*\n\s*${ONE_SEND}[ \t]*\n\s*end tell\s*$`,
  String.raw`^\s*${TELL_MESSAGES}[ \t]*\n\s*set (?<service>[A-Za-z]+) to 1st (?:service|account) whose service type = iMessage[ \t]*\n\s*${ONE_SEND}(?: of \k<service>)?[ \t]*\n\s*end tell\s*$`,
].map((pattern) => new RegExp(pattern));
const AS_WRITTEN = /^(?:'[^']*'|"(?:[^"\\$`]|\\[^\r])*"|\\[^\r\n]|[A-Za-z0-9_./-])+$/;
const HIDDEN_OR_QUOTE_LIKE = /(?![\n\t])\p{Cc}|[\u200E\u200F\u2028\u2029\u202A-\u202E\u2066-\u2069\u201C\u201D]/u;
const BETWEEN_WORDS = /^(?:[ \t]|\\\n)*$/;

const unquoted = (value: string) => value.replace(/\\(["\\])/g, "$1");

function onlyOneSend(command: string): { to: string; text: string } | null {
  const script = HIDDEN_OR_QUOTE_LIKE.test(command) ? null : readShell(command);
  if (!script || script.nested.length || script.commands.length !== 1) return null;
  const { words, inputs, stdin } = script.commands[0]!;
  if (inputs.length || stdin.length || !/^(?:\/usr\/bin\/)?osascript$/.test(words[0]?.text ?? "")) return null;
  if (!words.every((word) => AS_WRITTEN.test(command.slice(word.start, word.end)))) return null;
  const gaps = [...words.map((word, i) => command.slice(i ? words[i - 1]!.end : 0, word.start)), command.slice(words.at(-1)!.end)];
  if (!gaps.every((gap) => BETWEEN_WORDS.test(gap))) return null;
  const lines: string[] = [];
  for (let i = 1; i < words.length; i += 2) {
    const line = words[i + 1];
    if (words[i]!.text !== "-e" || !line || line.dynamic) return null;
    lines.push(line.text);
  }
  const source = lines.join("\n");
  for (const form of ONE_SEND_SCRIPTS) {
    const found = form.exec(source)?.groups;
    if (found) return { text: unquoted(found.text!), to: unquoted(found.to!) };
  }
  return null;
}

function whyItAsks(send: CommandSend): string {
  if (send.reaches) return `This runs ${send.app} that ${send.reaches}, so it could send a message from your Mac. It asks first.`;
  if (send.unread) return `This ${send.unread}, which later.dog can't read, so it can't tell whether it sends a message from your Mac. It asks first.`;
  if (send.to && send.text) return "This sends a message from your Mac, and later.dog can't tell that it does only that. It asks first.";
  const who = send.to ? ` to ${send.to}` : "";
  return `This sends a message${who} from your Mac with ${send.app}. later.dog can't read ${send.to ? "what it says" : "who it goes to or what it says"}, so it asks first.`;
}

export function commandSendWords(send: CommandSend, command: string, shown?: Shown): string {
  const only = onlyOneSend(command.trim());
  if (only) return `To ${only.to}\n\n${only.text}`;
  const whole = [redactSecretsInText((shown?.command ?? command).trim()), ...(shown?.notes ?? [])].join("\n");
  return `${whyItAsks(send)}\n\n${whole}`;
}

const SYSTEM_PLACES = /^(?:\/usr\/bin|\/bin|\/usr\/sbin|\/sbin|\/usr\/libexec|\/opt\/homebrew\/(?:s?bin|opt)|\/usr\/local\/(?:s?bin|opt)|\/System|\/Library\/Apple)\//;
const INTERPRETERS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish", "python", "python3", "python2", "node", "nodejs", "ruby", "perl", "php", "swift", "deno", "bun", "tsx", "ts-node", "osascript", "Rscript", "lua"]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish", "osascript"]);
const SCRIPT_EXTENSION = /\.(?:sh|bash|zsh|fish|py|pyw|js|mjs|cjs|ts|mts|cts|rb|pl|php|swift|lua|r|applescript|scpt|jxa|command|tool)$/i;
const LEADERS = new Set(["sudo", "env", "exec", "command", "nohup", "time", "nice", "caffeinate", "arch", "xcrun", "open", "xargs", "{", "!", "if", "then", "else", "elif", "do", "while", "until"]);
const SCRIPT_FILE = /\.(?:scpt|scptd|applescript|jxa|workflow|shortcut)$/i;
const READ_ONLY_SHORTCUT = /^(?:get|show|list|read|find|check|count|search|look\s?up|what|which|how|view)\b/i;
const DECODER = /\b(?:base64\s+(?:-d|-D|--decode)|base32\s+(?:-d|--decode)|basenc\b[^|;&]*(?:-d|--decode)|xxd\s+(?:-r|-p\s+-r)|uudecode|openssl\s+(?:enc\b[^|;&]*-d|base64\b[^|;&]*-d)|gunzip|zcat|unxz|bunzip2|b64decode|atob\s*\(|fromCharCode|decode\s*\(\s*["']?(?:base64|hex|rot13)|Buffer\.from\([^)]*,\s*["'](?:base64|hex)["']\))/i;
const PIPED_INTO = /\|&?\s*(?:sudo\s+)?(?:\S*\/)?(?:sh|bash|zsh|dash|ksh|fish|osascript|python[23]?|node|ruby|perl|php)\b(?![^\S\n]+-[a-zA-Z]*[ceE]\b)(?![^\S\n]+[^\s|;&-])/;
const DYNAMIC_RUN = /<\(|\b(?:exec|eval)\s*\(|\bnew\s+Function\b|\bFunction\s*\(|\b__import__\s*\(|\bcompile\s*\(|\b(?:sh|bash|zsh|dash|ksh|fish|osascript)\s+(?:-[a-zA-Z]+\s+)*(?:-[a-zA-Z]*[ce][a-zA-Z]*)\s+["']?\$/;
const EVAL_WORD = /(?:^|[;&|(\n]\s*)(?:sudo\s+)?eval\s+(.*)/;
const KNOWN_EVAL = /^["']?\$\(\s*(?:\S*\/)?(?:brew\s+shellenv|ssh-agent\b|pyenv\s+(?:init|virtualenv-init)|rbenv\s+init|nodenv\s+init|direnv\s+hook|starship\s+init|fnm\s+env|zoxide\s+init|mise\s+activate|rtx\s+activate|goenv\s+init|jenv\s+init|conda\s+shell\.\w+\s+hook)\b[^`;]*\)["']?\s*$/;
const KNOWN_SOURCE = /(?:^|\/)(?:\.nvm\/nvm\.sh|\.zshrc|\.zshenv|\.zprofile|\.bashrc|\.bash_profile|\.profile|\.cargo\/env|bin\/activate|\.venv\/bin\/activate)$/;

const RUNS_INPUT = /^(?:sh|bash|zsh|dash|ksh|fish|osascript|python(?:\d+(?:\.\d+)?)?|node|nodejs|ruby|perl|php|expect|tclsh)$/;
const SENDERS_BY_NAME = new Set(["sendmail", "mailx", "mail", "msmtp", "mutt", "shortcuts"]);
const TAKES_A_VALUE = new Set(["-l", "-o", "-O", "+o", "+O", "--rcfile", "--init-file"]);
const CODE_FROM_ELSEWHERE = /^(?:-m.*|-V|--version|--help|--test|--run(?:=.*)?)$/;
const WHOLE_VARIABLE = /^\$(?:\{?\w+\}?$|\()/;
const GROUP_PIPED = /(?<!\|)\|&?\s*(?:\(|\{\s)\s*$/;
const TYPED_MAIL_EVIDENCE = /\s-[st](?:\s|$)|\s<\s|<</;
const PYTHON_MAILS = /\.sendmail\s*\(/;
const MOST_NESTING = 6;
const RUNNERS = new Set(["uv", "uvx", "poetry", "pipenv", "pdm", "rye", "hatch", "pixi", "conda", "pnpm", "npx", "yarn", "bunx", "mise", "pyenv", "rbenv", "nodenv", "timeout", "gtimeout"]);
const RUNNER_STEPS = new Set(["run", "exec", "x", "dlx"]);
const LOADS_FIRST = /(?:^|[\s;&|(])(?:export\s+)?(?:NODE_OPTIONS|PYTHONPATH|PYTHONSTARTUP|PYTHONHOME|PYTHONUSERBASE|PERL5OPT|PERL5LIB|RUBYOPT|RUBYLIB|BASH_ENV|ENV|ZDOTDIR|DYLD_\w+|LD_PRELOAD)=/;
const NODE_PRELOAD = /^(?:-r|--require|--import|--loader|--experimental-loader)(?:=(.+))?$/;
const PYTHONS = /^python(?:\d+(?:\.\d+)?)?$/;
const JAVASCRIPTS = new Set(["node", "nodejs", "bun", "tsx", "ts-node", "deno"]);
const OTHER_LANGUAGES: Record<string, CodeLanguage> = { perl: "Perl", ruby: "Ruby", php: "PHP", lua: "Lua", Rscript: "R" };
const APPLESCRIPT_SHELL = /\bdo\s+shell\s+script\s+"((?:\\.|[^"\\])*)"(?!\s*&)/g;
const JXA_SHELL = /\bdoShellScript\s*\(\s*(["'])((?:\\.|(?!\1)[^\\])*)\1\s*\)/g;
const APPLESCRIPT_STARTS = /\b(?:ObjC|NSTask|NSAppleScript|run\s+script|load\s+script|store\s+script)\b|\$\.\w/;

type Inline = { language: "shell" | "AppleScript" | "JXA" | CodeLanguage | "Swift"; code: string; dynamic: boolean; ranges: [number, number][] };

function commandWords(command: ShellCommand): ShellWord[] {
  const all = command.words;
  let i = 0;
  for (;;) {
    const word = all[i]?.text;
    const before = all[i - 1]?.text ?? "";
    if (word === undefined) break;
    const skip = /^[A-Za-z_]\w*=/.test(word) || LEADERS.has(word) || RUNNERS.has(word)
      || ((LEADERS.has(before) || RUNNERS.has(before) || RUNNER_STEPS.has(before)) && word.startsWith("-"))
      || (RUNNERS.has(before) && RUNNER_STEPS.has(word))
      || (before === "timeout" && /^\d/.test(word))
      || (before === "-n" && all[i - 2]?.text === "nice")
      || (/^-[A-Za-z]*[ug]$/.test(before) && all.slice(0, i).some((earlier) => earlier.text === "sudo"));
    if (!skip) break;
    i++;
  }
  return all.slice(i);
}

const baseName = (word: string) => word.split("/").at(-1)!;

function namedFile(word: string): boolean {
  return word.includes("/") && !SYSTEM_PLACES.test(word) && !/(?:^|\/)node_modules\/\.bin\//.test(word);
}

function languageOf(base: string): Inline["language"] | null {
  if (PYTHONS.test(base)) return "Python";
  if (JAVASCRIPTS.has(base)) return "JavaScript";
  if (SHELLS.has(base)) return base === "osascript" ? "AppleScript" : "shell";
  if (base === "swift") return "Swift";
  return OTHER_LANGUAGES[base] ?? null;
}

function inlineFlag(language: Inline["language"], word: string): boolean {
  if (language === "Python") return /^-[A-Za-z]*c$/.test(word);
  if (language === "JavaScript") return /^(?:-[a-z]*[ep]|--eval|--print)$/.test(word);
  if (language === "shell") return /^-[A-Za-z]*c[A-Za-z]*$/.test(word) || word === "--command";
  if (language === "PHP") return word === "-r";
  return /^-[A-Za-z]*[eE]$/.test(word);
}

function fromWords(language: Inline["language"], code: ShellWord[]): Inline {
  return { language, code: code.map((word) => word.text).join("\n"), dynamic: code.some((word) => word.dynamic), ranges: code.map((word) => [word.start, word.end]) };
}

function inlineProgram(command: ShellCommand): Inline | null {
  const [name, ...rest] = commandWords(command);
  if (!name) return null;
  const base = name.text.split("/").at(-1)!;
  const found = languageOf(base);
  if (!found) return null;
  if (found === "AppleScript") {
    const lines = rest.flatMap((word, i) => (word.text === "-e" && rest[i + 1] ? [rest[i + 1]!] : []));
    const language = rest.some((word, i) => word.text === "-l" && /^javascript$/i.test(rest[i + 1]?.text ?? "")) ? "JXA" : "AppleScript";
    if (lines.length) return fromWords(language, lines);
  } else if (base === "deno" && rest[0]?.text === "eval" && rest[1]) {
    return fromWords(found, [rest[1]]);
  } else {
    const flag = rest.findIndex((word) => inlineFlag(found, word.text));
    if (flag >= 0) {
      const code = rest.slice(flag + 1).find((word) => !word.text.startsWith("-") || word.quoted);
      return code ? fromWords(found, [code]) : null;
    }
  }
  if (!command.stdin.length || command.inputs.length) return null;
  if (rest.some((word) => word.text === "-m" || (!word.text.startsWith("-") && !/^\d/.test(word.text)))) return null;
  return {
    language: found === "AppleScript" && rest.some((word, i) => word.text === "-l" && /^javascript$/i.test(rest[i + 1]?.text ?? "")) ? "JXA" : found,
    code: command.stdin.map((input) => input.text).join("\n"),
    dynamic: command.stdin.some((input) => input.dynamic),
    ranges: command.stdin.map((input) => [input.start, input.end]),
  };
}

function scriptRun(command: ShellCommand): string | null {
  const [first, ...more] = commandWords(command);
  if (!first) return null;
  const name = first.text;
  const rest = more.map((word) => word.text);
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
    const preload = rest.findIndex((word) => NODE_PRELOAD.test(word));
    if (preload >= 0 && JAVASCRIPTS.has(base)) return `runs the script ${NODE_PRELOAD.exec(rest[preload]!)![1] ?? rest[preload + 1] ?? ""}`.trimEnd();
    if (inlineProgram(command) || rest.includes("-m")) return null;
    const operands = rest.filter((word) => !word.startsWith("-") && !/^\d/.test(word));
    const operand = SHELLS.has(base) ? operands[0] : operands.find((word) => word.includes("/") || SCRIPT_EXTENSION.test(word));
    if (operand && operand !== "-") return `runs the script ${operand}`;
    if (base === "osascript" && (command.inputs.length || operand === "-")) return "runs an AppleScript from a file";
    if (command.inputs[0]) return `runs the script ${command.inputs[0]}`;
    return null;
  }
  if (namedFile(name)) return `runs the script ${name}`;
  return null;
}

function evalsUnknown(command: string): boolean {
  const found = EVAL_WORD.exec(command);
  return found !== null && !KNOWN_EVAL.test(found[1]!.split(/\s*(?:&&|\|\||;)\s*/)[0]!.trim());
}

function readsCodeFromInput(command: ShellCommand, depth: number): boolean {
  if (command.words.some((word, i) => word.text === "command" && /^-[vV]$/.test(command.words[i + 1]?.text ?? ""))) return false;
  const flag = command.words.findIndex((word) => word.text === "-I" || word.text === "-J");
  const replaced = flag < 0 ? undefined : command.words[flag + 1];
  let words = commandWords(command);
  while (words[0] && (words[0] === replaced || words[0].text.startsWith("-") || LEADERS.has(baseName(words[0].text)))) words = words.slice(1);
  const [name, ...rest] = words;
  if (command.words.some((word) => word.text === "xargs")) {
    return !name || name.text === "{}" || command.words.some((word) => RUNS_INPUT.test(baseName(word.text)) || SENDERS_BY_NAME.has(baseName(word.text)));
  }
  if (!name) return false;
  const base = baseName(name.text);
  const args = rest.map((word) => word.text);
  if (name.dynamic && WHOLE_VARIABLE.test(name.text)) return true;
  if (base === "eval") return rest.some((word) => word.dynamic);
  if (base === "crontab") return args.length === 0 || args.includes("-");
  if (base === "at" || base === "batch") return !args.includes("-l") && !args.includes("-f");
  if (!RUNS_INPUT.test(base) || command.inputs.length || command.stdin.length) return false;
  const language = languageOf(base);
  const code = language ? args.findIndex((arg) => inlineFlag(language, arg)) : -1;
  if (code >= 0) return language === "shell" && takesInputAsCode(args[code + 1] ?? "", depth + 1);
  if (args.some((arg) => CODE_FROM_ELSEWHERE.test(arg) || (arg === "-v" && JAVASCRIPTS.has(base)))) return false;
  if (args.includes("-") || (SHELLS.has(base) && args.includes("-s"))) return true;
  return args.every((arg, i) => /^[-+<>]/.test(arg) || TAKES_A_VALUE.has(args[i - 1] ?? ""));
}

function takesInputAsCode(text: string, depth: number): boolean {
  const script = depth > MOST_NESTING ? null : readShell(text);
  if (!script) return true;
  return script.commands.some((command) => readsCodeFromInput(command, depth)) || script.nested.some((nested) => takesInputAsCode(nested, depth + 1));
}

function pipesIntoCode(text: string): boolean {
  return readShell(text)?.commands.some((command) => {
    const first = command.words.find((word) => word.text !== "{");
    return first !== undefined && GROUP_PIPED.test(text.slice(0, first.start)) && readsCodeFromInput(command, 0);
  }) ?? false;
}

function textSend(view: string): CommandSend | null {
  if (LOADS_FIRST.test(view)) return { app: "a command", unread: "sets where programs load their code from" };
  const runsText = PIPED_INTO.test(view) || pipesIntoCode(view) || DYNAMIC_RUN.test(view) || evalsUnknown(view);
  if (DECODER.test(view) && (runsText || /\$\(|`/.test(view))) return { app: "a decoded command", unread: "runs a command it decodes first" };
  if (runsText) return { app: "a command built while it runs", unread: "runs text it builds or receives as a command" };
  return null;
}

function appleScriptSend(inline: Inline, depth: number): CommandSend | null {
  const pattern = inline.language === "JXA" ? JXA_SHELL : APPLESCRIPT_SHELL;
  const calls = inline.code.match(inline.language === "JXA" ? /\bdoShellScript\b/g : /\bdo\s+shell\s+script\b/g)?.length ?? 0;
  const literals = [...inline.code.matchAll(pattern)].map((found) => found.at(-1)!.replace(/\\(["'\\])/g, "$1"));
  if (literals.length !== calls) return { app: "AppleScript", unread: "runs a shell command it builds while it runs" };
  for (const literal of literals) {
    const send = sendsIn(literal, depth + 1);
    if (send) return send;
  }
  if (APPLESCRIPT_STARTS.test(inline.code)) return { app: "AppleScript", reaches: "can start other programs" };
  const reaches = scriptReach(inline.language === "JXA", inline.code);
  return reaches ? { app: "AppleScript", reaches } : null;
}

function inlineSend(inline: Inline, depth: number): CommandSend | null {
  if (inline.language === "shell") return inline.dynamic ? { app: "a command built while it runs", unread: "runs text it builds or receives as a command" } : sendsIn(inline.code, depth + 1);
  if (inline.language === "AppleScript" || inline.language === "JXA") return inline.dynamic ? { app: "AppleScript", unread: "runs AppleScript it builds while it runs" } : appleScriptSend(inline, depth);
  if (inline.language === "Swift") return { app: "Swift code", unread: "runs Swift code" };
  if (inline.dynamic) return { app: `${inline.language} code`, unread: `runs ${inline.language} code it builds while it runs` };
  const reaches = codeReach(inline.language, inline.code);
  return reaches ? { app: `${inline.language} code`, reaches } : null;
}

function shellView(text: string, script: ShellScript, programs: (Inline | null)[]): string {
  const ranges = script.commands.flatMap((command, i) => [
    ...command.stdin.map((input): [number, number] => [input.start, input.end]),
    ...(programs[i] && programs[i]!.language !== "shell" && programs[i]!.language !== "AppleScript" && programs[i]!.language !== "JXA" ? programs[i]!.ranges : []),
  ]).sort((a, b) => b[0] - a[0]);
  let view = text;
  for (const [start, end] of ranges) view = `${view.slice(0, start)}_${view.slice(end)}`;
  return view;
}

function sendsIn(text: string, depth: number): CommandSend | null {
  if (!text.trim()) return null;
  const shown = scriptSend(text);
  if (shown) return shown;
  if (depth > MOST_NESTING) return { app: "a command", unread: "runs commands nested too deep to follow" };
  const script = readShell(text);
  if (!script) return { app: "a command", unread: "runs a command whose quotes or brackets don't close" };
  const programs = script.commands.map(inlineProgram);
  const view = shellView(text, script, programs);
  const found = shortcutSend(view) ?? mailSend(view) ?? textSend(view);
  if (found) return found;
  for (const [i, command] of script.commands.entries()) {
    const run = scriptRun(command);
    if (run) return { app: "a script", unread: run };
    const inline = programs[i];
    const send = inline ? inlineSend(inline, depth) : null;
    if (send) return send;
  }
  for (const nested of script.nested) {
    const send = sendsIn(nested, depth + 1);
    if (send) return send;
  }
  return null;
}
