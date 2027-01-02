const PLAIN_STEP = /^[\w ./~@:-]+$/;
const MAC_ONLY = /keychain|imessage|applescript|avfoundation|videotoolbox|xcode|simulator|notar|codesign|darwin|macos|\.app\b|\.dmg\b|(?<![a-z])(?:ios|mac|library)(?![a-z])/i;
const FOLDER = /^[\w.@~/][\w.@/-]*$/;
const RELATIVE = /^[\w.@][\w.@/-]*$/;
const MEDIA = /\.(?:mp4|mov|mkv|webm|m4v|m4a|mp3|wav|flac|gif)$/i;
const INTEGER = /^-?\d+$/;
const FOLDER_FLAGS = new Set(["-C", "--dir", "--prefix", "--filter"]);
const INSTALL_FLAGS = new Set(["--frozen-lockfile", "--prefer-offline", "--no-audit", "--no-fund"]);
const CODECS = new Set(["copy", "libx264", "libx265", "libvpx-vp9", "aac", "libopus", "libmp3lame"]);
const BLENDER = "/Applications/Blender.app/Contents/MacOS/Blender";
const SHELL_OPTIONS = /^ *set +(?:-e|-[eu]*o +pipefail) *(?:&&|;)/;
const TO_LOG = /(?: +2>&1| +[12&]?>>? *(?:\/dev\/null|(?:\/tmp\/)?[\w-][\w.-]*\.(?:log|txt)))/.source;
const FILTERED = /(?: *\|&? *(?:(?:head|tail)(?: +-(?:n *\+?)?\d+)?|grep(?: +-(?:[EFinvwco]+|[ABCm] *\d+))* +(?:"[^"$`\\]*"|'[^']*'|[\w.:=/][\w.:=/-]*)))/.source;
const EXIT_STATUS = /(?: *; *echo +(?:"[\w :=-]*\$\?"|[\w:=-]*\$\?))/.source;
const OUTPUT_TRIM = new RegExp(`${TO_LOG}*(?:${FILTERED}${TO_LOG}*)*${EXIT_STATUS}? *$`);

const paths = (args: readonly string[]) => args.every(arg => RELATIVE.test(arg));
const media = (arg: string) => RELATIVE.test(arg) && MEDIA.test(arg);

function tool(name: string, args: readonly string[]): boolean {
  if (name === "vitest") return args[0] === "run" && paths(args.slice(1));
  if (name === "jest") return paths(args);
  if (name === "eslint") return args.length > 0 && paths(args);
  if (name === "tsc") return args.length === 0 || (args.length === 1 && ["--noEmit", "-b"].includes(args[0]!));
  if (name === "pytest") return args.every(arg => ["-q", "-v", "-x"].includes(arg) || RELATIVE.test(arg));
  return false;
}

function packageWork(args: readonly string[]): boolean {
  let at = 0;
  if (FOLDER_FLAGS.has(args[at] ?? "")) {
    if (!FOLDER.test(args[at + 1] ?? "")) return false;
    at += 2;
  }
  const run = args[at] === "run";
  if (run) at++;
  const [verb, ...rest] = args.slice(at);
  if (verb === "test" || verb === "test:unit") return paths(rest);
  if (["build", "typecheck", "lint"].includes(verb ?? "")) return rest.length === 0;
  if (run) return false;
  if (["install", "i", "ci"].includes(verb ?? "")) return rest.every(arg => INSTALL_FLAGS.has(arg));
  return verb === "exec" && tool(rest[0] ?? "", rest.slice(1));
}

function ffmpeg(args: readonly string[]): boolean {
  if (args.length < 3 || !media(args.at(-1)!)) return false;
  let inputs = 0;
  for (let at = 0; at < args.length - 1; at++) {
    const flag = args[at];
    if (flag === "-an") continue;
    if (at + 1 >= args.length - 1) return false;
    const value = args[++at]!;
    if (flag === "-i") {
      if (++inputs !== 1 || !media(value)) return false;
    } else if (flag === "-c:v" || flag === "-c:a") {
      if (!CODECS.has(value)) return false;
    } else if (flag === "-crf") {
      if (!INTEGER.test(value)) return false;
    } else return false;
  }
  return inputs === 1;
}

function work(name: string, args: readonly string[]): boolean {
  if (["pnpm", "npm", "yarn", "bun"].includes(name)) return packageWork(args);
  if (name === "npx") return tool(args[0] ?? "", args.slice(1));
  if (name === "python" || name === "python3") return args[0] === "-m" && args[1] === "pytest" && tool("pytest", args.slice(2));
  if (name === "cargo") return ["build", "test", "check", "clippy"].includes(args[0] ?? "") && args.slice(1).every(arg => ["--release", "--workspace", "--all-targets"].includes(arg));
  if (name === "go") return ["build", "test"].includes(args[0] ?? "") && paths(args.slice(1));
  if (name === "ffmpeg") return ffmpeg(args);
  if (name === "blender" || name === BLENDER) return ["-b", "--background"].includes(args[0] ?? "") && RELATIVE.test(args[1] ?? "") && /\.blend$/i.test(args[1] ?? "") &&
    ((args.length === 3 && args[2] === "-a") || (args.length === 4 && args[2] === "-f" && INTEGER.test(args[3]!)));
  return tool(name, args);
}

export function runsElsewhere(command: string, cwd = ""): boolean {
  if (MAC_ONLY.test(cwd)) return false;
  let working = false;
  for (const piece of command.replace(SHELL_OPTIONS, "").split("&&")) {
    const step = piece.replace(OUTPUT_TRIM, "");
    if (step.match(PLAIN_STEP)?.[0] !== step) return false;
    const [name, ...args] = step.trim().split(/ +/);
    if (MAC_ONLY.test(name === BLENDER ? args.join(" ") : step)) return false;
    if (name === "cd") {
      if (args.length !== 1 || !FOLDER.test(args[0]!)) return false;
    } else {
      if (!work(name ?? "", args)) return false;
      working = true;
    }
  }
  return working;
}
