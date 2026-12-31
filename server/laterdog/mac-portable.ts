export interface ShellStep { words: string[]; piped: boolean; writes: boolean }

export function shellSteps(command: string): { steps: ShellStep[]; sure: boolean } {
  const steps: ShellStep[] = [];
  let words: string[] = [];
  let word: string | null = null;
  let quote = "";
  let piped = false;
  let redirect = "";
  let writes = false;
  let sure = true;
  const add = (text: string) => { word = (word ?? "") + text; };
  const endWord = () => {
    if (word === null) return;
    if (redirect) {
      if (redirect === ">" && word !== "/dev/null" && !/^\d*-?$/.test(word)) writes = true;
      redirect = "";
    } else words.push(word);
    word = null;
  };
  const endStep = (pipe = false) => {
    endWord();
    if (words.length || writes) steps.push({ words, piped, writes });
    words = [];
    piped = pipe;
    redirect = "";
    writes = false;
  };
  for (let at = 0; at < command.length; at++) {
    const ch = command[at]!;
    const after = command[at + 1];
    if (quote) {
      if (ch === quote) quote = "";
      else if (quote === "\"" && (ch === "`" || (ch === "$" && after === "("))) { sure = false; break; }
      else if (quote === "\"" && ch === "\\" && after !== undefined && "\"\\$`\n".includes(after)) { at++; if (after !== "\n") add(after); }
      else add(ch);
    } else if (ch === "'" || ch === "\"") { quote = ch; add(""); }
    else if (ch === "\\") { at++; if (after !== undefined && after !== "\n") add(after); }
    else if (ch === "`" || ch === "(" || ch === ")" || (ch === "<" && after === "<") || (ch === "$" && after === "'")) { sure = false; break; }
    else if (ch === "#" && word === null) { const end = command.indexOf("\n", at); at = (end === -1 ? command.length : end) - 1; }
    else if (ch === " " || ch === "\t") endWord();
    else if (ch === "\n" || ch === ";") endStep();
    else if (ch === ">" || ch === "<" || (ch === "&" && after === ">")) {
      if (word !== null && /^\d+$/.test(word)) word = null;
      else endWord();
      while (">&|".includes(command[at + 1] ?? " ")) at++;
      redirect = ch === "<" ? "<" : ">";
    } else if (ch === "&" || ch === "|") {
      const doubled = after === ch;
      if (doubled) at++;
      endStep(ch === "|" && !doubled);
    } else add(ch);
  }
  if (quote) sure = false;
  endStep();
  return { steps, sure };
}

const ASSIGNMENT = /^([A-Za-z_]\w*)\+?=/;
const WRAPPERS = new Set(["nice", "nohup", "time", "env", "exec", "timeout", "heavy.sh"]);
const WRAPPER_VALUE = new Set(["-n", "-k", "-s"]);

export function baseName(word: string): string {
  return word.split("/").pop() ?? "";
}

export function unwrapped(words: readonly string[]): { assigned: string[]; rest: string[] } {
  const assigned: string[] = [];
  let at = 0;
  for (; at < words.length; at++) {
    const name = ASSIGNMENT.exec(words[at]!)?.[1];
    if (name) { assigned.push(name); continue; }
    const wrapper = baseName(words[at]!);
    if (!WRAPPERS.has(wrapper)) break;
    while (words[at + 1]?.startsWith("-")) at += WRAPPER_VALUE.has(words[at + 1]!) ? 2 : 1;
    if (wrapper === "timeout") at++;
  }
  return { assigned, rest: words.slice(at) };
}

const SIGN_IN = /TOKEN|KEY|SECRET|PASS|COOKIE|SESSION|AUTH|CRED|SIGN|CERT|CSC|APPLE/i;
const MAC_ONLY = [
  /\bios\b/i, /\bmacos\b/i, /\bdarwin\b/i, /\bmac\b/i, /\bdmg\b/i, /\bimessage\b/i, /\bkeychain\b/i, /\bxcode/i, /\bsimctl\b/i,
  /\.app\b/, /avfoundation/i, /videotoolbox/i, /\bmetal\b/i, /\blocalhost\b/i, /\b127\.0\.0\.1\b/, /\/(?:Applications|Library)\//,
  /(?:^| )(?:-u\b|--(?:remote|sign|publish|push|headed|ui|debug|fix|write|update|updateSnapshot|watch|token|otp|secret|password|api-?key|auth[\w-]*)\b)/,
  /_auth/i,
];
const QUIET = new Set(["cd", "pushd", "popd", "echo", "printf", "true", "pwd", "date", "mkdir", "sleep", "exit", "set"]);
const FILTERS = new Set(["tail", "head", "grep", "wc", "tee"]);
const SHELL_SETUP = new Set(["nvm.sh", "activate", ".zshrc", ".zprofile", ".bashrc", ".profile"]);
const READ_ONLY_GIT = new Set(["status", "log", "diff", "rev-parse", "show"]);
const TOOLS = new Set(["vitest", "jest", "tsc", "eslint", "mocha", "pytest"]);
const ASKS_ONLY = new Set(["--version", "--help", "-v", "-h"]);
const SCRIPT = /^(?:test|tests|gate|verify|check|typecheck|type-check|lint|build|e2e|bench|bundle)(?::(?:unit|integration|e2e|server|web|client|types|ci))?$/;
const FLAG_WITH_VALUE = /^(?:-C|-F|--dir|--filter|--prefix|--cwd)$/;
const LONE_FLAG = /^(?:-r|-s|-w|--recursive|--silent|--if-present|--workspace-root|--(?:dir|filter|prefix|cwd)=.*)$/;

function tool(name: string, args: readonly string[]): boolean {
  if (args.some((arg) => ASKS_ONLY.has(arg))) return false;
  return TOOLS.has(name) || (name === "playwright" && (args[0] === "test" || args[0] === "install"));
}

function launched(args: readonly string[]): boolean {
  const at = args.findIndex((arg) => !["-y", "--yes", "--no-install", "--"].includes(arg));
  return at !== -1 && tool(args[at]!, args.slice(at + 1));
}

function packageWork(args: readonly string[]): boolean {
  let at = 0;
  for (; args[at]?.startsWith("-"); at++) {
    if (FLAG_WITH_VALUE.test(args[at]!)) at++;
    else if (!LONE_FLAG.test(args[at]!)) return false;
  }
  if (args.includes("-g") || args.includes("--global")) return false;
  const [verb, ...rest] = args.slice(at);
  if (verb === undefined) return false;
  if (verb === "install" || verb === "i" || verb === "ci") return rest.every((arg) => arg.startsWith("-"));
  if (verb === "exec" || verb === "dlx") return launched(rest);
  if (verb === "run") return SCRIPT.test(rest[0] ?? "");
  return SCRIPT.test(verb) || tool(verb, rest);
}

function work(name: string, args: readonly string[]): boolean {
  if (name === "pnpm" || name === "npm" || name === "yarn" || name === "bun") return packageWork(args);
  if (name === "npx" || name === "pnpx" || name === "bunx") return launched(args);
  if (/^python(?:3(?:\.\d+)?)?$/.test(name)) return args[0] === "-m" && (args[1] === "pytest" || args[1] === "unittest");
  if (name === "node") return args[0] === "--test";
  if (name === "cargo") return ["build", "test", "check", "clippy"].includes(args[0] ?? "");
  if (name === "go") return args[0] === "build" || args[0] === "test";
  if (name === "make") return args.every((arg) => /^(?:-j\d*|all|build|test|check|lint)$/.test(arg));
  if (name === "docker") return args[0] === "build" || (args[0] === "compose" && args[1] === "build");
  if (name === "ffmpeg") {
    if (args.some((arg) => arg.includes("://"))) return false;
    const input = args.indexOf("-i");
    return input !== -1 && args.length > input + 2 && !args.at(-1)!.startsWith("-");
  }
  if (name.toLowerCase() === "blender") {
    const script = args.findIndex((arg) => arg === "-P" || arg === "--python");
    return args.some((arg) => arg === "-b" || arg === "--background")
      && (args.some((arg) => ["-a", "--render-anim", "-f", "--render-frame"].includes(arg)) || (script !== -1 && /render/i.test(args[script + 1] ?? "")));
  }
  return tool(name, args);
}

function stepKind({ words, piped, writes }: ShellStep): "work" | "setup" | null {
  const { assigned, rest } = unwrapped(words);
  const [program, ...args] = rest;
  const written = [...words.slice(0, words.length - rest.length), ...args].join(" ");
  if (assigned.some((name) => SIGN_IN.test(name)) || MAC_ONLY.some((pattern) => pattern.test(written))) return null;
  if (program === undefined) return writes ? null : "setup";
  const name = baseName(program);
  if (writes && (name === "echo" || name === "printf")) return null;
  if (QUIET.has(name) || (piped && FILTERS.has(name))) return "setup";
  if (name === "export") return args.some((arg) => SIGN_IN.test(arg.split("=")[0]!)) ? null : "setup";
  if (name === "source" || name === ".") return SHELL_SETUP.has(baseName(args[0] ?? "")) ? "setup" : null;
  if (name === "nvm") return args[0] === "use" ? "setup" : null;
  if (name === "git") return READ_ONLY_GIT.has((args[0] === "-C" ? args[2] : args[0]) ?? "") ? "setup" : null;
  return work(name, args) ? "work" : null;
}

export function runsElsewhere(command: string): boolean {
  const { steps, sure } = shellSteps(command);
  if (!sure) return false;
  const kinds = steps.map(stepKind);
  return !kinds.includes(null) && kinds.includes("work");
}
