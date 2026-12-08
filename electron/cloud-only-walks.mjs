import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const CLOUD_FOLDERS = ["Documents", "Desktop", "Library/Mobile Documents", "Library/CloudStorage"];
const DATA_VOLUME = "/system/volumes/data";
const DATALESS = 0x40000000;
const PROBE_TIMEOUT_MS = 8000;
const SCRIPT_MAX = 512 * 1024;
const NESTING_MAX = 6;
const ALTERNATIVES_MAX = 64;
const ADVICE = "Search there with mdfind -onlyin <folder> <words> (Spotlight, downloads nothing), list one folder at a time, read files by name, or walk a folder that holds nothing that is only in the cloud. For disk space use df -h.";

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish"]);
const RESERVED = new Set(["!", "{", "}", "if", "then", "elif", "else", "fi", "do", "done", "while", "until", "case", "esac", "in", "function", "coproc", "select"]);
const DECLARES = new Set(["export", "declare", "typeset", "local", "readonly"]);
const ALIASES = { gfind: "find", gdu: "du", gls: "ls", gtar: "tar", bsdtar: "tar", gcp: "cp", ggrep: "grep", egrep: "grep", fgrep: "grep", gegrep: "grep", gfgrep: "grep", fdfind: "fd", "ack-grep": "ack", gchmod: "chmod", gchown: "chown", gtimeout: "timeout", nodejs: "node" };
const CODE_FLAGS = { python: ["-c"], node: ["-e", "--eval", "-p", "--print"], bun: ["-e", "--eval", "-p", "--print"], deno: ["eval"], ruby: ["-e"], perl: ["-e", "-E"], php: ["-r"], osascript: ["-e"], swift: ["-e"] };

const WRAPPERS = {
  sudo: { values: "CDghpRrTtUu", long: ["--chdir", "--close-from", "--group", "--host", "--prompt", "--role", "--type", "--user", "--other-user", "--command-timeout"] },
  doas: { values: "Cu" },
  env: { values: "uPSC", long: ["--unset", "--chdir", "--split-string"], assignments: true },
  nice: { values: "n", long: ["--adjustment"] },
  nohup: {},
  time: {},
  exec: { values: "a" },
  builtin: {},
  command: { stopOn: "vV" },
  caffeinate: { values: "tw" },
  taskpolicy: { values: "cdgtlmjSp" },
  stdbuf: { values: "ioe" },
  ionice: { values: "cnp" },
  unbuffer: {},
  arch: { values: "ed" },
  watch: { values: "n", long: ["--interval"] },
  timeout: { values: "sk", long: ["--signal", "--kill-after"], positional: 1 },
};

const WALK_CODE = /\bos\.f?walk\s*\(|\.rglob\s*\(|\bglob\s*\([^)]*recursive\s*=\s*True|\.walk\s*\(|\bcopytree\s*\(|\bmake_archive\s*\(|recursive\s*:\s*true|\bFile::Find\b|\bFind\.find\b|\bDir\.glob\b|\bDir\[|["'`][^"'`\n]*\*\*[^"'`\n]*["'`]|\bwalkSync\b|\bglobSync\b|\benumerator(?:AtPath|AtURL)?\b|["'](?:du|find|tree|rg|fd)["'\s]|["']ls\s+-[A-Za-z]*R/;
const HOME_CODE = /expanduser\s*\(|Path\.home\s*\(|\bhomedir\s*\(|process\.env\.HOME\b|environ(?:\.get\s*\(\s*|\[\s*)["']HOME["']|ENV\[\s*["']HOME["']|\$ENV\{\s*HOME\s*\}|\$HOME\b|\bDir\.home\b|getenv\s*\(\s*["']HOME["']|NSHomeDirectory|homeDirectoryForCurrentUser|["'`]~["'`]|["'`](?:Documents|Desktop|Mobile Documents|CloudStorage)\/?["'`]/;
const CWD_CODE = /["'`]\.\/?["'`]|\bgetcwd\s*\(|\bPath\s*\(\s*\)|\bprocess\.cwd\s*\(|\bDir\.pwd\b|currentDirectoryPath/;
const CODE_PATH = /["'`]((?:~|\/)[^"'`\n]*)["'`]/g;

function skipQuoted(source, start) {
  const quote = source[start];
  let i = start + 1;
  while (i < source.length && source[i] !== quote) i += source[i] === "\\" && quote !== "'" ? 2 : 1;
  return i + 1;
}

function closingParen(source, start) {
  let depth = 1;
  let i = start;
  while (i < source.length) {
    const c = source[i];
    if (c === "\\") { i += 2; continue; }
    if (c === "'" || c === "\"" || c === "`") { i = skipQuoted(source, i); continue; }
    if (c === "(") depth++;
    else if (c === ")" && --depth === 0) return i;
    i++;
  }
  return source.length;
}

function dollar(source, start) {
  if (source[start] === "`") {
    let i = start + 1;
    while (i < source.length && source[i] !== "`") i += source[i] === "\\" ? 2 : 1;
    return { part: { sub: source.slice(start + 1, i).replace(/\\([`$\\])/g, "$1") }, next: i + 1 };
  }
  const after = source[start + 1];
  if (after === "(") {
    if (source[start + 2] === "(") {
      const end = source.indexOf("))", start + 3);
      return { part: { unknown: true }, next: end < 0 ? source.length : end + 2 };
    }
    const end = closingParen(source, start + 2);
    return { part: { sub: source.slice(start + 2, end) }, next: end + 1 };
  }
  if (after === "{") {
    let depth = 1;
    let i = start + 2;
    while (i < source.length) {
      if (source[i] === "{") depth++;
      else if (source[i] === "}" && --depth === 0) break;
      i++;
    }
    const inner = source.slice(start + 2, i);
    const plain = inner.match(/^([A-Za-z_][A-Za-z0-9_]*)(?::?-.*)?$/s);
    return { part: plain ? { param: plain[1] } : { unknown: true }, next: i + 1 };
  }
  const name = source.slice(start + 1).match(/^(?:[A-Za-z_][A-Za-z0-9_]*|[0-9@*#?$!-])/)?.[0];
  return name ? { part: { param: name }, next: start + 1 + name.length } : null;
}

const WORD_END = new Set([" ", "\t", "\n", ";", "&", "|", "(", ")", "<", ">"]);

function lex(source) {
  const tokens = [];
  const waiting = [];
  let i = 0;
  const readDouble = () => {
    const parts = [];
    let text = "";
    const flush = () => { parts.push({ text, quoted: true }); text = ""; };
    while (i < source.length && source[i] !== "\"") {
      const c = source[i];
      if (c === "\\" && i + 1 < source.length) {
        const next = source[i + 1];
        if (next !== "\n") text += "$`\"\\".includes(next) ? next : c + next;
        i += 2;
        continue;
      }
      if (c === "$" || c === "`") {
        const found = dollar(source, i);
        if (found) { flush(); parts.push({ ...found.part, quoted: true }); i = found.next; continue; }
      }
      text += c;
      i++;
    }
    i++;
    flush();
    return parts;
  };
  const readWord = () => {
    const parts = [];
    let text = "";
    const flush = () => { if (text) { parts.push({ text, quoted: false }); text = ""; } };
    while (i < source.length) {
      const c = source[i];
      if ((c === "<" || c === ">") && source[i + 1] === "(" && !text && !parts.length) {
        const end = closingParen(source, i + 2);
        parts.push({ sub: source.slice(i + 2, end) });
        i = end + 1;
        continue;
      }
      if (WORD_END.has(c)) break;
      if (c === "\\") {
        if (source[i + 1] !== "\n") { flush(); parts.push({ text: source[i + 1] ?? "", quoted: true }); }
        i += 2;
        continue;
      }
      if (c === "'") {
        flush();
        const end = source.indexOf("'", i + 1);
        const stop = end < 0 ? source.length : end;
        parts.push({ text: source.slice(i + 1, stop), quoted: true });
        i = stop + 1;
        continue;
      }
      if (c === "$" && source[i + 1] === "'") {
        flush();
        let j = i + 2;
        let value = "";
        while (j < source.length && source[j] !== "'") {
          if (source[j] === "\\" && j + 1 < source.length) { value += { n: "\n", t: "\t" }[source[j + 1]] ?? source[j + 1]; j += 2; continue; }
          value += source[j++];
        }
        parts.push({ text: value, quoted: true });
        i = j + 1;
        continue;
      }
      if (c === "\"") { flush(); i++; parts.push(...readDouble()); continue; }
      if (c === "$" || c === "`") {
        const found = dollar(source, i);
        if (found) { flush(); parts.push(found.part); i = found.next; continue; }
      }
      text += c;
      i++;
    }
    flush();
    return parts;
  };
  const readBodies = () => {
    while (waiting.length) {
      const { token, delimiter } = waiting.shift();
      const lines = [];
      while (i < source.length) {
        const found = source.indexOf("\n", i);
        const end = found < 0 ? source.length : found;
        const line = source.slice(i, end);
        i = end + 1;
        if ((token.strip ? line.replace(/^\t+/, "") : line) === delimiter) break;
        lines.push(line);
      }
      token.body = lines.join("\n");
    }
  };
  while (i < source.length) {
    const c = source[i];
    if (c === " " || c === "\t") { i++; continue; }
    if (c === "\\" && source[i + 1] === "\n") { i += 2; continue; }
    if (c === "#") { while (i < source.length && source[i] !== "\n") i++; continue; }
    if (c === "\n") { tokens.push({ op: "\n" }); i++; readBodies(); continue; }
    if ((c === "<" || c === ">") && source[i + 1] === "(") { tokens.push({ word: readWord() }); continue; }
    const redirect = source.slice(i, i + 12).match(/^(\d*)(&>>|&>|>>|>\||>&|<<<|<<-|<<|<&|<>|>|<)/);
    if (redirect) {
      i += redirect[0].length;
      while (source[i] === " " || source[i] === "\t") i++;
      const target = readWord();
      const kind = redirect[2];
      if (kind === "<<" || kind === "<<-") {
        const token = { body: "", strip: kind === "<<-", input: true };
        tokens.push(token);
        waiting.push({ token, delimiter: target.map(part => part.text ?? "").join("") });
      } else if (kind === "<<<") {
        tokens.push({ body: target.map(part => part.text ?? "").join(""), input: true });
      } else {
        tokens.push({ target, input: kind === "<" || kind === "<>" });
      }
      continue;
    }
    const op = source.slice(i, i + 3).match(/^(&&|\|\||;;&?|;&|\|&|[;&|()])/);
    if (op) { tokens.push({ op: op[1] }); i += op[1].length; continue; }
    tokens.push({ word: readWord() });
  }
  return tokens;
}

function commandsOf(tokens) {
  const commands = [];
  let current = null;
  let piped = false;
  const open = () => (current ??= { words: [], targets: [], bodies: [], piped, input: false });
  for (const token of tokens) {
    if (token.word) { open().words.push(token.word); continue; }
    if (token.target) { const command = open(); command.targets.push(token.target); command.input ||= token.input; continue; }
    if ("body" in token) { const command = open(); command.bodies.push(token); command.input = true; continue; }
    const pipe = token.op === "|" || token.op === "|&";
    if (current) commands.push(current);
    current = null;
    piped = pipe;
  }
  if (current) commands.push(current);
  return commands;
}

function escapeGlob(text) {
  return text.replace(/[\\*?[\]]/g, "\\$&");
}

function unescaped(text) {
  return text.replace(/\\(.)/g, "$1");
}

function isGlob(segment) {
  return /(^|[^\\])[*?[]/.test(segment);
}

function braces(text) {
  const match = text.match(/^(.*?)\{([^{}]*,[^{}]*)\}(.*)$/s);
  if (!match) return [text];
  return match[2].split(",").flatMap(choice => braces(match[1] + choice + match[3])).slice(0, ALTERNATIVES_MAX);
}

function withTilde(text, ctx) {
  if (text === "~" || text.startsWith("~/")) return ctx.home + text.slice(1);
  if ((text === "~+" || text.startsWith("~+/")) && ctx.cwd) return ctx.cwd + text.slice(2);
  const user = text.match(/^~([A-Za-z0-9._-]+)(\/.*)?$/s);
  if (user) return `${path.dirname(ctx.home)}/${user[1]}${user[2] ?? ""}`;
  return text.replace(/^([A-Za-z_][A-Za-z0-9_]*=)~(?=\/|$)/, (_, name) => name + ctx.home);
}

function parameter(name, ctx) {
  if (ctx.vars.has(name)) return ctx.vars.get(name);
  if (name === "HOME") return [{ text: ctx.home }];
  if (name === "USER" || name === "LOGNAME") return [{ text: path.basename(ctx.home) }];
  if (name === "PWD") return ctx.cwd ? [{ text: ctx.cwd }] : null;
  if (name === "TMPDIR") return [{ text: os.tmpdir() }];
  return null;
}

const UNKNOWN = { text: "", pattern: "*", glob: true, unknown: true };

function expandWord(parts, ctx) {
  let alternatives = [{ text: "", pattern: "", glob: false, unknown: false, partial: false }];
  parts.forEach((part, index) => {
    let options;
    if (part.text !== undefined) {
      const text = !part.quoted && index === 0 ? withTilde(part.text, ctx) : part.text;
      options = (part.quoted ? [text] : braces(text)).map(piece => ({ text: piece, pattern: part.quoted ? escapeGlob(piece) : piece, glob: !part.quoted && /[*?[]/.test(piece) }));
    } else if (part.param !== undefined) {
      const values = parameter(part.param, ctx);
      options = values ? values.map(value => ({ text: value.text, pattern: value.pattern ?? escapeGlob(value.text), glob: value.glob === true })) : [UNKNOWN];
    } else {
      options = [UNKNOWN];
    }
    const next = [];
    for (const left of alternatives) {
      for (const right of options) {
        if (next.length >= ALTERNATIVES_MAX) break;
        next.push({
          text: left.text + right.text,
          pattern: left.pattern + right.pattern,
          glob: left.glob || right.glob,
          unknown: left.unknown || (right.unknown === true && left.text === "" && left.pattern === ""),
          partial: left.partial || right.unknown === true,
        });
      }
    }
    alternatives = next;
  });
  return alternatives;
}

function located(word, ctx) {
  if (!word || word.unknown) return null;
  let pattern = word.glob ? word.pattern : escapeGlob(word.text);
  if (!pattern) return null;
  if (!pattern.startsWith("/")) {
    if (!ctx.cwd) return null;
    pattern = `${escapeGlob(ctx.cwd)}/${pattern}`;
  }
  pattern = path.posix.normalize(pattern);
  if (pattern.toLowerCase().startsWith(`${DATA_VOLUME}/`)) pattern = pattern.slice(DATA_VOLUME.length);
  return { pattern, shown: word.text || unescaped(pattern) };
}

function segmentMatches(segment, name) {
  if (!isGlob(segment)) return unescaped(segment).toLowerCase() === name.toLowerCase();
  let source = "";
  for (let i = 0; i < segment.length; i++) {
    const c = segment[i];
    if (c === "\\") { source += (segment[++i] ?? "").replace(/[.*+?^${}()|[\]\\/]/g, "\\$&"); continue; }
    if (c === "*") { source += ".*"; continue; }
    if (c === "?") { source += "."; continue; }
    if (c === "[") {
      const end = segment.indexOf("]", i + 2);
      if (end > 0) { source += `[${segment.slice(i + 1, end).replace(/^!/, "^").replace(/\\/g, "\\\\")}]`; i = end; continue; }
    }
    source += c.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
  }
  try { return new RegExp(`^${source}$`, "is").test(name); } catch { return true; }
}

function segments(text) {
  return text.split("/").filter(Boolean);
}

export function cloudTargets(pattern, depth, home) {
  const root = segments(pattern);
  const targets = [];
  for (const folder of CLOUD_FOLDERS) {
    const cloud = segments(path.join(home, folder));
    let k = 0;
    let deep = false;
    while (k < root.length && k < cloud.length) {
      if (root[k] === "**") { deep = true; break; }
      if (!segmentMatches(root[k], cloud[k])) break;
      k++;
    }
    if (!deep && k < Math.min(root.length, cloud.length)) continue;
    if (deep) { targets.push({ path: `/${cloud.join("/")}`, depth: Infinity }); continue; }
    if (root.length <= cloud.length) {
      targets.push({ path: `/${cloud.join("/")}`, depth: depth - (cloud.length - root.length) });
      continue;
    }
    const firstGlob = root.findIndex(isGlob);
    const fixed = firstGlob < 0 ? root.length : Math.max(firstGlob, cloud.length);
    const rest = root.slice(fixed);
    targets.push({
      path: `/${[...cloud, ...root.slice(cloud.length, fixed).map(unescaped)].join("/")}`,
      depth: rest.includes("**") ? Infinity : depth + rest.length,
    });
  }
  return targets.filter(target => target.depth >= 1);
}

function scan(args, { values = "", long = [] } = {}) {
  const flags = new Map();
  const positionals = [];
  for (let i = 0; i < args.length; i++) {
    const word = args[i];
    const text = word.text;
    if (word.unknown || word.partial || text === "-" || !text.startsWith("-")) { positionals.push(word); continue; }
    if (text === "--") { positionals.push(...args.slice(i + 1)); break; }
    if (text.startsWith("--")) {
      const at = text.indexOf("=");
      const name = at < 0 ? text : text.slice(0, at);
      if (at < 0 && long.includes(name)) { flags.set(name, args[i + 1]?.text ?? ""); i++; } else flags.set(name, at < 0 ? "" : text.slice(at + 1));
      continue;
    }
    for (let k = 1; k < text.length; k++) {
      const letter = text[k];
      if (values.includes(letter)) {
        const rest = text.slice(k + 1);
        if (rest) flags.set(letter, rest);
        else { flags.set(letter, args[i + 1]?.text ?? ""); i++; }
        break;
      }
      flags.set(letter, "");
    }
  }
  return { flags, positionals };
}

function levels(value) {
  const parsed = Number.parseInt(value ?? "", 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : Infinity;
}

function local(word) {
  return word.unknown || word.partial || !/^[^/]*[^/\\]:/.test(word.text);
}

function sources(positionals) {
  return positionals.slice(0, -1).filter(local);
}

function grepWalk(args) {
  const { flags, positionals } = scan(args, { values: "efmABCdDX", long: ["--regexp", "--file", "--max-count", "--after-context", "--before-context", "--context", "--directories", "--devices", "--include", "--exclude", "--exclude-dir", "--exclude-from", "--label", "--binary-files"] });
  const recursive = flags.has("r") || flags.has("R") || flags.has("--recursive") || flags.has("--dereference-recursive") || flags.get("d") === "recurse" || flags.get("--directories") === "recurse";
  if (!recursive) return null;
  const given = flags.has("e") || flags.has("f") || flags.has("--regexp") || flags.has("--file");
  return { roots: given ? positionals : positionals.slice(1), depth: Infinity, kind: "reads", fallback: "cwd" };
}

const WALKERS = {
  find(args) {
    const roots = [];
    let i = 0;
    while (i < args.length && /^-[HLPEXdsx]+$/.test(args[i].text)) i++;
    for (; i < args.length; i++) {
      const word = args[i];
      if (word.text === "-f") { if (args[i + 1]) roots.push(args[i + 1]); i++; continue; }
      if (!word.unknown && (word.text.startsWith("-") || word.text === "(" || word.text === "!")) break;
      roots.push(word);
    }
    const expression = args.slice(i).map(word => word.text);
    const at = expression.indexOf("-maxdepth");
    const reads = expression.some(text => /^-(exec|execdir|ok|okdir)$/.test(text));
    return { roots, depth: at >= 0 ? levels(expression[at + 1]) : Infinity, kind: reads ? "reads" : "lists", fallback: "cwd" };
  },
  du(args) {
    const { positionals } = scan(args, { values: "BdIt", long: ["--exclude", "--max-depth", "--block-size", "--threshold", "--time-style", "--files0-from", "--exclude-from"] });
    return { roots: positionals, depth: Infinity, kind: "lists", fallback: "cwd" };
  },
  ls(args) {
    const { flags, positionals } = scan(args, { values: "D", long: ["--color", "--format", "--sort", "--time", "--block-size", "--hide", "--ignore", "--indicator-style", "--quoting-style", "--tabsize", "--time-style", "--width"] });
    const depth = flags.has("R") || flags.has("--recursive") ? Infinity : flags.has("d") || flags.has("--directory") ? 0 : 1;
    return { roots: positionals, depth, kind: "lists", fallback: "cwd" };
  },
  tree(args) {
    const { flags, positionals } = scan(args, { values: "LPIoHT", long: ["--charset", "--filelimit", "--timefmt", "--sort", "--fromfile"] });
    return { roots: positionals, depth: flags.has("L") ? levels(flags.get("L")) : Infinity, kind: "lists", fallback: "cwd" };
  },
  grep: grepWalk,
  rg(args) {
    const { flags, positionals } = scan(args, { values: "efgtTmABCdjMEr", long: ["--regexp", "--file", "--glob", "--iglob", "--type", "--type-not", "--type-add", "--type-clear", "--max-count", "--after-context", "--before-context", "--context", "--max-depth", "--maxdepth", "--threads", "--max-columns", "--encoding", "--sort", "--sortr", "--replace", "--path-separator", "--pre", "--pre-glob", "--colors", "--color", "--context-separator", "--field-match-separator", "--field-context-separator", "--dfa-size-limit", "--regex-size-limit", "--max-filesize", "--ignore-file", "--engine", "--hostname-bin", "--hyperlink-format"] });
    if (flags.has("--type-list") || flags.has("--version") || flags.has("--help") || flags.has("h")) return null;
    const listing = flags.has("--files");
    const given = listing || flags.has("e") || flags.has("f") || flags.has("--regexp") || flags.has("--file");
    const depth = flags.get("d") ?? flags.get("--max-depth") ?? flags.get("--maxdepth");
    return { roots: given ? positionals : positionals.slice(1), depth: depth === undefined ? Infinity : levels(depth), kind: listing ? "lists" : "reads", fallback: "stdin" };
  },
  ag(args) {
    const { flags, positionals } = scan(args, { values: "ABCGgm", long: ["--depth", "--file-search-regex", "--ignore", "--ignore-dir", "--pager", "--after", "--before", "--context", "--max-count", "--workers", "--path-to-ignore"] });
    return { roots: flags.has("g") ? positionals : positionals.slice(1), depth: flags.has("--depth") ? levels(flags.get("--depth")) : Infinity, kind: flags.has("g") ? "lists" : "reads", fallback: "stdin" };
  },
  ack(args) {
    const { flags, positionals } = scan(args, { values: "ABCgm", long: ["--type", "--ignore-dir", "--ignore-file", "--match", "--max-count", "--output", "--pager", "--after-context", "--before-context", "--context"] });
    const listing = flags.has("f") || flags.has("g");
    return { roots: listing ? positionals : positionals.slice(1), depth: flags.has("n") ? 1 : Infinity, kind: listing ? "lists" : "reads", fallback: "stdin" };
  },
  fd(args) {
    const { flags, positionals } = scan(args, { values: "dEetxXjScoS", long: ["--max-depth", "--exact-depth", "--min-depth", "--extension", "--type", "--exclude", "--exec", "--exec-batch", "--threads", "--size", "--changed-within", "--changed-before", "--owner", "--max-results", "--color", "--path-separator", "--ignore-file", "--base-directory", "--search-path", "--batch-size", "--format"] });
    const extra = flags.has("--search-path") ? [{ text: flags.get("--search-path"), pattern: escapeGlob(flags.get("--search-path")), glob: false }] : [];
    const depth = flags.get("d") ?? flags.get("--max-depth") ?? flags.get("--exact-depth");
    const runs = flags.has("x") || flags.has("X") || flags.has("--exec") || flags.has("--exec-batch");
    return { roots: [...positionals.slice(1), ...extra], depth: depth === undefined ? Infinity : levels(depth), kind: runs ? "reads" : "lists", fallback: "cwd" };
  },
  tar(args) {
    const texts = args.map(word => word.text);
    const oldStyle = texts[0] && !texts[0].startsWith("-") && /^[A-Za-z]+$/.test(texts[0]) ? texts[0] : "";
    const letters = [oldStyle, ...texts.filter(text => /^-[A-Za-z]+$/.test(text))].join("");
    if (!/[cru]/.test(letters) && !texts.some(text => /^--(create|append|update)$/.test(text))) return null;
    const roots = [];
    let i = oldStyle ? 1 + [...oldStyle].filter(letter => "fbCTXIs".includes(letter)).length : 0;
    for (; i < args.length; i++) {
      const text = args[i].text;
      if (/^--(file|directory|files-from|exclude-from|exclude|blocking-factor|format|options|strip-components)$/.test(text)) { i++; continue; }
      if (text.startsWith("--")) continue;
      if (/^-[A-Za-z]+$/.test(text)) { if (/[fbCTXIs]$/.test(text)) i++; continue; }
      roots.push(args[i]);
    }
    return { roots, depth: texts.includes("-n") || texts.includes("--no-recursion") ? 0 : Infinity, kind: "reads", fallback: "none" };
  },
  zip(args) {
    const { flags, positionals } = scan(args, { values: "bntPZ", long: ["--temp-path", "--suffixes", "--from-date", "--password", "--compression-method"] });
    if (!flags.has("r") && !flags.has("R") && !flags.has("--recurse-paths") && !flags.has("--recurse-patterns")) return null;
    return { roots: positionals.slice(1), depth: Infinity, kind: "reads", fallback: "none" };
  },
  ditto(args) {
    const { positionals } = scan(args, { long: ["--arch", "--bom"] });
    return { roots: sources(positionals), depth: Infinity, kind: "reads", fallback: "none" };
  },
  rsync(args) {
    const { flags, positionals } = scan(args, { values: "eBfTM" });
    if (!flags.has("r") && !flags.has("a") && !flags.has("--recursive") && !flags.has("--archive")) return null;
    return { roots: sources(positionals), depth: Infinity, kind: "reads", fallback: "none" };
  },
  cp(args) {
    const { flags, positionals } = scan(args, { values: "tS", long: ["--target-directory", "--suffix", "--backup", "--reflink", "--sparse", "--preserve", "--no-preserve"] });
    if (!flags.has("R") && !flags.has("r") && !flags.has("a") && !flags.has("--recursive") && !flags.has("--archive")) return null;
    return { roots: flags.has("t") || flags.has("--target-directory") ? positionals : sources(positionals), depth: Infinity, kind: "reads", fallback: "none" };
  },
  scp(args) {
    const { flags, positionals } = scan(args, { values: "cFiJlLoPS" });
    if (!flags.has("r")) return null;
    return { roots: sources(positionals), depth: Infinity, kind: "reads", fallback: "none" };
  },
  chmod: ownerWalk,
  chown: ownerWalk,
  chgrp: ownerWalk,
  chflags: ownerWalk,
  xattr(args) {
    const { flags, positionals } = scan(args);
    if (!flags.has("r")) return null;
    return { roots: positionals.slice(flags.has("w") ? 2 : flags.has("d") || flags.has("p") ? 1 : 0), depth: Infinity, kind: "lists", fallback: "none" };
  },
  code: editorWalk,
  cursor: editorWalk,
  subl: editorWalk,
  zed: editorWalk,
};

function ownerWalk(args) {
  const { flags, positionals } = scan(args);
  if (!flags.has("R")) return null;
  return { roots: positionals.slice(1), depth: Infinity, kind: "lists", fallback: "none" };
}

function editorWalk(args) {
  const { positionals } = scan(args, { long: ["--goto", "--profile", "--user-data-dir", "--extensions-dir", "--locale"] });
  return { roots: positionals, depth: Infinity, kind: "reads", fallback: "none" };
}

function unwrap(spec, args) {
  let i = 0;
  let positional = spec.positional ?? 0;
  while (i < args.length) {
    const word = args[i];
    const text = word.text;
    if (word.unknown) break;
    if (spec.assignments && /^[A-Za-z_][A-Za-z0-9_]*=/.test(text)) { i++; continue; }
    if (text === "--") { i++; break; }
    if (text.startsWith("--")) { i += !text.includes("=") && spec.long?.includes(text) ? 2 : 1; continue; }
    if (text.startsWith("-") && text.length > 1) {
      const letters = text.slice(1);
      if (spec.stopOn && [...letters].some(letter => spec.stopOn.includes(letter))) return null;
      const at = [...letters].findIndex(letter => spec.values?.includes(letter));
      i += at >= 0 && at === letters.length - 1 ? 2 : 1;
      continue;
    }
    if (positional > 0) { positional--; i++; continue; }
    break;
  }
  return args.slice(i);
}

function insideCloud(file, home) {
  const lower = file.toLowerCase();
  return CLOUD_FOLDERS.some(folder => {
    const root = path.join(home, folder).toLowerCase();
    return lower === root || lower.startsWith(`${root}/`);
  });
}

function nested(ctx) {
  return { ...ctx, stack: [...ctx.stack], nesting: ctx.nesting + 1 };
}

function scriptText(word, ctx) {
  const place = word && !word.glob && !word.partial ? located(word, ctx) : null;
  if (!place) return null;
  const file = unescaped(place.pattern);
  if (insideCloud(file, ctx.home)) return null;
  try {
    const info = fs.statSync(file);
    if (!info.isFile() || info.size > SCRIPT_MAX) return null;
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

function assignment(parts, ctx) {
  const first = parts[0];
  if (!first || first.quoted || first.text === undefined) return false;
  const match = first.text.match(/^([A-Za-z_][A-Za-z0-9_]*)\+?=(.*)$/s);
  if (!match) return false;
  const valueParts = [...(match[2] ? [{ text: match[2], quoted: false }] : []), ...parts.slice(1)];
  const values = valueParts.length ? expandWord(valueParts, ctx) : [{ text: "", pattern: "", glob: false }];
  ctx.vars.set(match[1], values.some(value => value.unknown || value.partial) ? null : values.map(value => ({ text: value.text })));
  return true;
}

function judgeShell(args, command, ctx, found) {
  const { flags, positionals } = scan(args, { values: "oO", long: ["--rcfile", "--init-file"] });
  if (flags.has("c")) {
    if (positionals[0] && !positionals[0].unknown) judgeSource(positionals[0].text, nested(ctx), found);
    return;
  }
  if (positionals[0] && !positionals[0].unknown && positionals[0].text !== "-") {
    const code = scriptText(positionals[0], ctx);
    if (code !== null) judgeSource(code, { ...nested(ctx), file: true }, found);
    return;
  }
  for (const body of command.bodies) judgeSource(body.body, nested(ctx), found);
}

function interpreterOf(name) {
  if (/^python[\d.]*$/.test(name)) return "python";
  if (/^perl[\d.]*$/.test(name)) return "perl";
  if (/^ruby[\d.]*$/.test(name)) return "ruby";
  return CODE_FLAGS[name] ? name : null;
}

function judgeCode(interpreter, label, args, command, ctx, found) {
  const flags = CODE_FLAGS[interpreter];
  const pieces = [];
  let script = null;
  for (let i = 0; i < args.length; i++) {
    const word = args[i];
    const text = word.text;
    const clustered = !text.startsWith("--") && flags.some(flag => flag.length === 2 && flag.startsWith("-") && new RegExp(`^-[A-Za-z]*${flag[1]}$`).test(text));
    if (flags.includes(text) || clustered) { pieces.push(args[i + 1]?.text ?? ""); i++; continue; }
    if (interpreter === "python" && text === "-m") return;
    if (text.startsWith("-") && text !== "-") continue;
    if ((interpreter === "deno" || interpreter === "bun") && text === "run") continue;
    if (!pieces.length) script = word;
    break;
  }
  let fromFile = ctx.file === true;
  if (!pieces.length && script && script.text !== "-") {
    const code = scriptText(script, ctx);
    if (code !== null) { pieces.push(code); fromFile = true; }
  }
  if (!pieces.length) for (const body of command.bodies) pieces.push(body.body);
  const code = pieces.join("\n");
  if (!code || !WALK_CODE.test(code)) return;
  const roots = [];
  for (const match of code.matchAll(CODE_PATH)) {
    const literal = match[1];
    if (/^\/+$/.test(literal)) continue;
    const text = literal === "~" || literal.startsWith("~/") ? ctx.home + literal.slice(1) : literal;
    const place = located({ text, pattern: text.replace(/[\\[\]?]/g, "\\$&"), glob: text.includes("*") }, ctx);
    if (place && (!fromFile || insideCloud(unescaped(place.pattern), ctx.home))) roots.push(place);
  }
  if (!fromFile && HOME_CODE.test(code)) roots.push({ pattern: escapeGlob(ctx.home), shown: "~" });
  if (!fromFile && CWD_CODE.test(code) && ctx.cwd) roots.push({ pattern: escapeGlob(ctx.cwd), shown: ctx.cwd });
  for (const root of roots) found.walks.push({ verb: `This ${label} code`, root, depth: Infinity, kind: "reads" });
}

function changeDirectory(name, args, ctx) {
  if (name === "popd") { ctx.cwd = ctx.stack.length ? ctx.stack.pop() : ctx.cwd; return; }
  const target = args.find(word => word.unknown || word.partial || !/^-[LPe@]+$/.test(word.text));
  if (name === "pushd") ctx.stack.push(ctx.cwd);
  if (!target) { ctx.cwd = ctx.home; return; }
  if (target.text === "-" && !target.unknown) { ctx.cwd = null; return; }
  const place = target.glob || target.partial ? null : located(target, ctx);
  ctx.cwd = place ? unescaped(place.pattern) : null;
}

function record(verb, walk, command, ctx, found, fed) {
  let roots = walk.roots;
  if (!roots.length) {
    if (fed && ctx.file) return;
    if (fed) { found.walks.push({ verb, root: null, depth: walk.depth, kind: walk.kind }); return; }
    if (walk.fallback === "none" || (walk.fallback === "stdin" && (command.piped || command.input))) return;
    roots = [{ text: ".", pattern: ".", glob: false }];
  }
  for (const root of roots) {
    const place = located(root, ctx);
    if (place || !ctx.file) found.walks.push({ verb, root: place, depth: walk.depth, kind: walk.kind });
  }
}

function feeder(name, args) {
  if (name === "parallel") {
    const stop = args.findIndex(word => word.text === ":::" || word.text === "::::");
    return { rest: unwrap({ values: "jSL" }, stop < 0 ? args : args.slice(0, stop)) ?? [], replace: "{}" };
  }
  let replace = null;
  let i = 0;
  while (i < args.length && args[i].text.startsWith("-") && !args[i].unknown) {
    const text = args[i].text;
    if (text === "--") { i++; break; }
    if (/^-[IJ]$/.test(text)) { replace = args[i + 1]?.text ?? null; i += 2; continue; }
    if (/^-[IJ]./.test(text)) { replace = text.slice(2); i++; continue; }
    if (text.startsWith("-i")) { replace = text.slice(2) || "{}"; i++; continue; }
    if (/^-[ELPRSadns]$/.test(text)) { i += 2; continue; }
    i++;
  }
  return { rest: args.slice(i), replace };
}

function run(words, command, ctx, found, fed) {
  let start = 0;
  while (start < words.length && !words[start].unknown && RESERVED.has(words[start].text)) start++;
  const [head, ...args] = words.slice(start);
  if (!head || head.unknown || head.partial) return;
  const base = path.basename(head.text);
  const name = ALIASES[base] ?? base;
  if (name === "for") {
    if (args[0] && args[1]?.text === "in") ctx.vars.set(args[0].text, args.slice(2).some(word => word.unknown || word.partial) ? null : args.slice(2));
    else if (args[0]) ctx.vars.set(args[0].text, null);
    return;
  }
  if (name === "cd" || name === "pushd" || name === "popd") return changeDirectory(name, args, ctx);
  if (name === "read") {
    for (const word of scan(args, { values: "adnNptu" }).positionals) ctx.vars.set(word.text, null);
    return;
  }
  if (DECLARES.has(name)) {
    for (const word of args) {
      const match = word.text.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s);
      if (match) ctx.vars.set(match[1], word.unknown || word.partial ? null : [{ text: match[2] }]);
    }
    return;
  }
  if (name === "eval") return judgeSource(args.map(word => word.text).join(" "), nested(ctx), found);
  if (name === "source" || name === ".") return;
  if (SHELLS.has(name)) return judgeShell(args, command, ctx, found);
  const interpreter = interpreterOf(name);
  if (interpreter) return judgeCode(interpreter, base, args, command, ctx, found);
  if (name === "xargs" || name === "parallel") {
    const { rest, replace } = feeder(name, args);
    const fedWords = rest.length ? rest : [{ text: "echo", pattern: "echo", glob: false }];
    return run(fedWords.map(word => (replace && word.text.includes(replace) ? { ...word, unknown: true } : word)), command, ctx, found, true);
  }
  const wrapper = WRAPPERS[name];
  if (wrapper) {
    const rest = unwrap(wrapper, args);
    if (rest) run(rest, command, ctx, found, fed);
    return;
  }
  const walker = WALKERS[name];
  if (!walker) return;
  const walk = walker(args);
  if (walk) record(base, walk, command, ctx, found, fed);
}

function judgeCommand(command, ctx, found) {
  for (const parts of [...command.words, ...command.targets]) {
    for (const part of parts) if (part.sub !== undefined) judgeSource(part.sub, nested(ctx), found);
  }
  let words = command.words;
  while (words.length && assignment(words[0], ctx)) words = words.slice(1);
  const expanded = words.flatMap(parts => expandWord(parts, ctx));
  for (const word of ctx.file ? [] : expanded.slice(1)) {
    const place = located(word, ctx);
    if (place && cloudTargets(place.pattern, Infinity, ctx.home).length) found.mentions.push(place);
  }
  run(expanded, command, ctx, found, false);
}

function judgeSource(source, ctx, found) {
  if (ctx.nesting > NESTING_MAX || typeof source !== "string" || !source.trim()) return;
  for (const command of commandsOf(lex(source))) judgeCommand(command, ctx, found);
}

function runFile(file, args) {
  return new Promise(resolve => {
    execFile(file, args, { timeout: PROBE_TIMEOUT_MS, maxBuffer: 1 << 20, encoding: "utf8" }, (error, stdout) => {
      resolve({ stdout: String(stdout ?? ""), failed: Boolean(error), timedOut: Boolean(error && (error.killed || error.signal)) });
    });
  });
}

async function cloudOnly({ path: target, depth, kind }, run) {
  if (!(depth >= 1)) return null;
  const described = await run("/usr/bin/stat", ["-L", "-f", "%Xf %HT", target]);
  const [flags, ...type] = described.stdout.trim().split(" ");
  if (described.failed || type.join(" ") !== "Directory") return null;
  if (Number.parseInt(flags, 16) & DATALESS) return { item: target };
  const below = kind === "lists" ? depth - 1 : depth;
  if (below < 1) return null;
  const listed = await run("/usr/bin/find", ["-H", target, ...(Number.isFinite(below) ? ["-maxdepth", String(below)] : []), ...(kind === "lists" ? ["-type", "d"] : []), "-flags", "+dataless", "-print", "-quit"]);
  const item = listed.stdout.split("\n")[0];
  if (item) return { item };
  return listed.timedOut ? { slow: true } : null;
}

function firstHit(checks, run) {
  return new Promise(resolve => {
    let pending = checks.length;
    let slow = null;
    const settle = () => { if (--pending === 0) resolve(slow); };
    for (const check of checks) {
      cloudOnly(check, run).then(result => {
        if (result?.item) resolve({ check, result });
        if (result?.slow) slow ??= { check, result };
        settle();
      }, settle);
    }
  });
}

function tilde(file, home) {
  if (file === home) return "~";
  return file.startsWith(`${home}/`) ? `~${file.slice(home.length)}` : file;
}

async function refusalFor(found, home, run) {
  const checks = [];
  const seen = new Set();
  for (const walk of found.walks) {
    for (const root of walk.root ? [walk.root] : found.mentions) {
      for (const target of cloudTargets(root.pattern, walk.depth, home)) {
        const key = `${target.path}\0${target.depth}\0${walk.kind}`;
        if (seen.has(key)) continue;
        seen.add(key);
        checks.push({ ...target, kind: walk.kind, verb: walk.verb, shown: root.shown });
      }
    }
  }
  if (!checks.length) return null;
  const hit = await firstHit(checks, run);
  if (!hit) return null;
  const { check, result } = hit;
  if (result.slow) {
    return `${check.verb} would go through ${tilde(check.shown, home)}, and later.dog couldn't check in time whether it holds files that are only in iCloud or another cloud drive. Going through those makes the Mac download every one of them, which can fill its disk. ${ADVICE}`;
  }
  return `${check.verb} would go through ${tilde(result.item, home)}, which is only in iCloud or another cloud drive, so the Mac would download all of it, and anything else there that is only in the cloud, which can fill its disk. ${ADVICE}`;
}

const CRUDE_WALK = /(?:^|[\s;&|(`])(?:find|du|tree|rg|fd|ag|ditto|grep\s+-[A-Za-z]*[rR]|ls\s+-[A-Za-z]*R)\b[^\n;&|]*(?:~|\$HOME|\$\{HOME\}|\/Users\b|\s\/(?:\s|$))/;

export async function cloudWalkRefusal(command, { cwd, home = os.homedir(), platform = process.platform, run = runFile } = {}) {
  if (platform !== "darwin" || typeof command !== "string" || !command.trim()) return null;
  const found = { walks: [], mentions: [] };
  try {
    judgeSource(command, { home, cwd: cwd ?? home, vars: new Map(), stack: [], nesting: 0 }, found);
  } catch {
    if (!CRUDE_WALK.test(command)) return null;
    found.walks = [{ verb: "This command", root: { pattern: escapeGlob(home), shown: "~" }, depth: Infinity, kind: "reads" }];
  }
  return refusalFor(found, home, run);
}

export async function cloudFolderRefusal(target, { verb, depth = Infinity, kind = "reads", home = os.homedir(), platform = process.platform, run = runFile } = {}) {
  if (platform !== "darwin" || typeof target !== "string" || !target) return null;
  return refusalFor({ walks: [{ verb, root: { pattern: escapeGlob(path.resolve(target)), shown: target }, depth, kind }], mentions: [] }, home, run);
}
