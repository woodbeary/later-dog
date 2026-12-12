const RUNNERS = "(?:pnpm|npm|yarn|bun)";
const HEAVY: ReadonlyArray<readonly [RegExp, string]> = [
  [new RegExp(`^${RUNNERS}(?:\\s+(?:-\\S+|--\\S+))*\\s+(?:install|i|ci|add)(?:\\s|$)`), "a package install"],
  [/^(?:pnpm|yarn|bun)$/, "a package install"],
  [new RegExp(`^${RUNNERS}(?:\\s+(?:-\\S+|--\\S+))*\\s+(?:run\\s+)?(?:build|test|tests|typecheck|type-check|e2e|test:\\S+|build:\\S+)(?:\\s|$)`), "a build or test suite"],
  [/^(?:npx|pnpx|bunx|pnpm\s+(?:exec|dlx)|yarn\s+dlx)\s+(?:-\S+\s+)*(?:tsc|next|vite|webpack|playwright|turbo|nx)(?:\s|$)/, "a build or test suite"],
  [/^(?:tsc|next\s+build|vite\s+build|webpack|turbo\s+run|nx\s+run|playwright\s+test)(?:\s|$)/, "a build or test suite"],
  [/^(?:pip3?|python3?\s+-m\s+pip|uv\s+pip)\s+install(?:\s|$)/, "a package install"],
  [/^(?:uv\s+sync|poetry\s+install|pipenv\s+install|conda\s+(?:install|create)|bundle\s+install|composer\s+install)(?:\s|$)/, "a package install"],
  [/^(?:cargo\s+(?:build|test|install)|go\s+(?:build|test)|gradle\w*|\.\/gradlew|mvn|xcodebuild|swift\s+build|cmake\s+--build)(?:\s|$)/, "a build or test suite"],
  [/^(?:docker|podman)\s+(?:build|compose|buildx|run)(?:\s|$)/, "a container build or run"],
  [/^(?:ffmpeg|whisper|blender)(?:\s|$)/, "media processing"],
];
const QUICK = /(?:^|\s)(?:--version|-v|--help|-h)(?:\s|$)/;
const ENV_PREFIX = /^(?:[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|\S*)\s+)+/;
const WRAPPERS = /^(?:sudo|time|nice|nohup|env|exec|command)\s+/;

export function segments(command: string): string[] {
  const parts: string[] = [];
  let current = "";
  let quote: string | null = null;
  for (let index = 0; index < command.length; index += 1) {
    const ch = command[index];
    if (quote) {
      if (ch === "\\" && quote === "\"" && index + 1 < command.length) { current += ch + command[index + 1]; index += 1; continue; }
      if (ch === quote) quote = null;
      current += ch;
      continue;
    }
    if (ch === "\\" && index + 1 < command.length) { current += ch + command[index + 1]; index += 1; continue; }
    if (ch === "'" || ch === "\"") { quote = ch; current += ch; continue; }
    if (ch === "$" && command[index + 1] === "(") { parts.push(current); current = ""; index += 1; continue; }
    if (ch === "&" && command[index + 1] === "&") { parts.push(current); current = ""; index += 1; continue; }
    if (ch === "&" && command[index + 1] !== ">" && command[index - 1] !== ">" && command[index - 1] !== "<") { parts.push(current); current = ""; continue; }
    if (ch === "|" || ch === ";" || ch === "\n" || ch === "(" || ch === ")" || ch === "`") { parts.push(current); current = ""; if (ch === "|" && command[index + 1] === "|") index += 1; continue; }
    current += ch;
  }
  parts.push(current);
  return parts.map((part) => part.trim()).filter(Boolean);
}

function bare(segment: string): string {
  let out = segment;
  for (let pass = 0; pass < 4; pass += 1) {
    const next = out.replace(ENV_PREFIX, "").replace(WRAPPERS, "").replace(/^cd\s+\S+\s*$/, "");
    if (next === out) break;
    out = next;
  }
  return out.trim();
}

export function heavyCommandKind(command: string): string | null {
  for (const segment of segments(command)) {
    const plain = bare(segment);
    if (!plain || QUICK.test(plain)) continue;
    for (const [pattern, kind] of HEAVY) if (pattern.test(plain)) return kind;
  }
  return null;
}

const ASKS_ONLY = /(?:^|\s)(?:--version|--help)(?:\s|$)/;
const QUOTED = /'[^']*'|"(?:\\.|[^"\\])*"/g;
const PIPED_INSTALLER = /(?:^|[\s;&|(])(?:curl|wget)\s[^;&|\n]*\|\s*(?:sudo\s+(?:-\S+\s+)*)?(?:ba|z|da)?sh(?:\s|$)/;
const NOWHERE = new Set(["-", "/dev/null", "/dev/stdout", "/dev/stderr"]);
const REDIRECT_TO_FILE = />>?\|?\s*(?!&)([^\s;|()<>]+)/g;
const TOOLCHAIN_INSTALLS: readonly RegExp[] = [
  /^rustup\s+(?:toolchain\s+install|install|update|target\s+add|component\s+add)(?:\s|$)/,
  /^(?:nvm|fnm|volta|pyenv|rbenv|asdf|mise|sdk|pipx|gem|deno)\s+install(?:\s|$)/,
  /^mise\s+use(?:\s|$)/,
  /^uv\s+(?:tool|python)\s+install(?:\s|$)/,
  /^go\s+(?:install|get|mod\s+download)(?:\s|$)/,
  /^(?:apt(?:-get)?|dnf|yum|brew|apk|zypper|pacman)\s+(?:install|add|-S)(?:\s|$)/,
  /^dotnet\s+(?:tool\s+install|restore)(?:\s|$)/,
  /^(?:npx|pnpx|bunx|pnpm\s+(?:exec|dlx)|yarn\s+dlx)\s+(?:-\S+\s+)*playwright\s+install(?:\s|$)/,
  /^playwright\s+install(?:\s|$)/,
  /^(?:pip3?|python3?\s+-m\s+pip)\s+download(?:\s|$)/,
];
const BIG_DOWNLOADS: readonly RegExp[] = [
  /^(?:huggingface-cli|hf)\s+download(?:\s|$)/,
  /^(?:ollama|docker|podman)\s+pull(?:\s|$)/,
  /^git\s+lfs\s+(?:pull|fetch)(?:\s|$)/,
];

function words(plain: string): string[] {
  return plain.split(/\s+/).filter(Boolean).map((word) => word.replace(/^(['"])(.*)\1$/, "$2"));
}

function redirectsToFile(plain: string): boolean {
  for (const found of plain.matchAll(REDIRECT_TO_FILE)) if (!NOWHERE.has(found[1] ?? "")) return true;
  return false;
}

function curlWritesFile(args: readonly string[]): boolean {
  for (let at = 0; at < args.length; at += 1) {
    const arg = args[at]!;
    if (arg === "--remote-name" || arg === "--remote-name-all" || arg.startsWith("--output-dir")) return true;
    if (arg === "--output") return !NOWHERE.has(args[at + 1] ?? "-");
    if (arg.startsWith("--output=")) return !NOWHERE.has(arg.slice("--output=".length));
    if (!/^-[A-Za-z]+/.test(arg) || arg.startsWith("--")) continue;
    const letters = arg.slice(1);
    if (letters.includes("O")) return true;
    const out = letters.indexOf("o");
    if (out === -1) continue;
    const target = out === letters.length - 1 ? args[at + 1] ?? "-" : letters.slice(out + 1);
    return !NOWHERE.has(target);
  }
  return false;
}

function wgetWritesFile(args: readonly string[]): boolean {
  if (args.includes("--spider")) return false;
  for (let at = 0; at < args.length; at += 1) {
    const arg = args[at]!;
    if (arg === "--output-document") return !NOWHERE.has(args[at + 1] ?? "-");
    if (arg.startsWith("--output-document=")) return !NOWHERE.has(arg.slice("--output-document=".length));
    if (!/^-[A-Za-z]+/.test(arg) || arg.startsWith("--")) continue;
    const out = arg.indexOf("O");
    if (out === -1) continue;
    const target = out === arg.length - 1 ? args[at + 1] ?? "-" : arg.slice(out + 1);
    return !NOWHERE.has(target);
  }
  return true;
}

function tarPacksOrUnpacks(args: readonly string[]): boolean {
  const [first, ...rest] = args;
  if (first !== undefined && !first.startsWith("-") && /[cxruA]/.test(first)) return true;
  return args.some((arg) => /^--(?:extract|create|get|append|update|concatenate|catenate)(?:=|$)/.test(arg) || (/^-[A-Za-z]+$/.test(arg) && /[cxruA]/.test(arg)))
    && !rest.includes("--list");
}

function unzipUnpacks(args: readonly string[]): boolean {
  return !args.some((arg) => /^-[A-Za-z]*[lvtZp]/.test(arg));
}

export function diskHeavyKind(command: string): string | null {
  const heavy = heavyCommandKind(command);
  if (heavy) return heavy;
  if (PIPED_INSTALLER.test(command.replace(QUOTED, "\"\""))) return "a toolchain install";
  for (const segment of segments(command)) {
    const plain = bare(segment);
    if (!plain || ASKS_ONLY.test(plain)) continue;
    const [head = "", ...args] = words(plain);
    if (/^git\s+(?:(?:-C|-c)\s+\S+\s+|--?\S+\s+)*clone(?:\s|$)/.test(plain) || /^gh\s+repo\s+clone(?:\s|$)/.test(plain)) return "a repository clone";
    if (head === "curl" && (curlWritesFile(args) || redirectsToFile(plain))) return "a download";
    if (head === "wget" && (wgetWritesFile(args) || redirectsToFile(plain))) return "a download";
    if (BIG_DOWNLOADS.some((pattern) => pattern.test(plain))) return "a download";
    if (head === "tar" && tarPacksOrUnpacks(args)) return "packing or unpacking an archive";
    if (head === "unzip" && unzipUnpacks(args)) return "packing or unpacking an archive";
    if (/^(?:7z|7za|7zz)\s+[xeau](?:\s|$)/.test(plain)) return "packing or unpacking an archive";
    if (TOOLCHAIN_INSTALLS.some((pattern) => pattern.test(plain))) return "a toolchain install";
  }
  return null;
}

const REMEMBER_MS = 30 * 60_000;
const MAX_REMEMBERED = 2_000;

export class HeavyCommandGuard {
  readonly #refused = new Map<string, number>();
  readonly #now: () => number;

  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  check(threadId: string, command: string): string | null {
    const kind = heavyCommandKind(command);
    if (!kind) return null;
    const key = `${threadId}\0${command.trim().replace(/\s+/g, " ")}`;
    const now = this.#now();
    const refusedAt = this.#refused.get(key);
    if (refusedAt !== undefined && now - refusedAt < REMEMBER_MS) {
      this.#refused.delete(key);
      return null;
    }
    this.#refused.set(key, now);
    if (this.#refused.size > MAX_REMEMBERED) {
      for (const [old, at] of this.#refused) if (now - at >= REMEMBER_MS || this.#refused.size > MAX_REMEMBERED) this.#refused.delete(old);
    }
    return `This looks like ${kind}. Every dog in this home shares one machine, so run it on your own cloud computer with run_on_computer (folder and command), which keeps installed packages there between runs. If run_on_computer is unavailable or fails for this command, run the same command here again and it will go ahead.`;
  }
}

export interface ShellGuardContext {
  active: boolean;
  threadId: string;
  payload: Record<string, unknown>;
}

export function preToolUseDecision(guard: HeavyCommandGuard, context: ShellGuardContext): Record<string, unknown> | null {
  if (!context.active || context.payload.tool_name !== "Bash") return null;
  const input = context.payload.tool_input;
  const command = input && typeof input === "object" ? (input as Record<string, unknown>).command : undefined;
  if (typeof command !== "string") return null;
  const refusal = guard.check(context.threadId, command);
  return refusal ? { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: refusal } : null;
}
