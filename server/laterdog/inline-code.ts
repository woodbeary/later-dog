export type CodeLanguage = "Python" | "JavaScript" | "Perl" | "Ruby" | "PHP" | "Lua" | "R";

const PYTHON_MODULES = new Set([
  "abc", "argparse", "array", "base64", "binascii", "bisect", "bz2", "calendar", "cmath", "collections", "configparser",
  "contextlib", "copy", "csv", "dataclasses", "datetime", "decimal", "difflib", "enum", "fnmatch", "fractions", "functools",
  "glob", "gzip", "hashlib", "heapq", "hmac", "html", "io", "itertools", "json", "locale", "lzma", "math", "numbers",
  "os", "pathlib", "plistlib", "pprint", "random", "re", "secrets", "shutil", "sqlite3", "statistics", "string",
  "struct", "sys", "tarfile", "tempfile", "textwrap", "time", "tomllib", "unicodedata", "uuid", "warnings",
  "zipfile", "zlib", "zoneinfo",
]);
const PYTHON_IMPORT = /^\s*(?:from\s+([\w.]+)\s+import\s+(?:\(?\s*[\w, ]+\)?|\*)|import\s+([\w.]+(?:\s+as\s+\w+)?(?:\s*,\s*[\w.]+(?:\s+as\s+\w+)?)*))\s*(?:#.*)?$/;
const PYTHON_STARTS = /\b(?:system|popen\w*|spawn\w*|exec[lv]\w*|fork\w*|posix_spawn\w*|startfile|create_subprocess_\w+)\b/;
const PYTHON_LOADS = /\b(?:load_extension|enable_load_extension)\b/;
const PYTHON_BUILDS = /\b(?:exec|eval|__import__|getattr|setattr|delattr|globals|locals|vars|breakpoint|help|builtins)\b|(?<!\bre\.)\bcompile\b|\b__(?!(?:name|main|file)__\b)\w+__\b|\bsys\s*\.\s*(?:modules|path|meta_path|path_hooks)\b|\b(?:Formatter|get_field|attrgetter|methodcaller)\b/;

const JS_MODULES = new Set([
  "assert", "buffer", "crypto", "events", "fs", "fs/promises", "os", "path", "perf_hooks", "querystring", "readline",
  "stream", "stream/promises", "string_decoder", "timers", "timers/promises", "url", "util", "zlib",
]);
const JS_REQUIRE = /\brequire\s*\(\s*(["'])(?:node:)?([\w/.-]+)\1\s*\)/g;
const JS_IMPORT = /\bimport\s+(?:[\w*{}\s,]+\s+from\s+)?(["'])(?:node:)?([\w/.-]+)\1/g;
const JS_NETWORK = /\b(?:fetch|WebSocket|EventSource|XMLHttpRequest|navigator|Bun|Deno|Worker|importScripts|WebAssembly)\b/;
const JS_STARTS = /\b(?:getBuiltinModule|binding|_linkedBinding|dlopen|mainModule|execve|createRequire|module)\b/;
const JS_BUILDS = /\b(?:eval|Function|constructor|prototype|__proto__|getPrototypeOf|setPrototypeOf|getOwnPropertyDescriptors?|getOwnPropertyNames|Reflect|Proxy|globalThis|global|window|self|prepareStackTrace|captureStackTrace|callee|caller)\b|\b(?:this|process)\s*\[|\\u|\bimport\s*\(/;
const JS_COMPUTED_KEY = /[\w$)\]]\s*\[(?!\s*(?:-?\d+|"[^"\\\n]*"|'[^'\\\n]*')\s*\])/;

const OTHER_REACHES = /\b(?:\w*exec\w*|system|spawn\w*|popen|fork|\w*eval\w*|require\w*|use|import|load\w*|include\w*|do|open\w*|\w*socket\w*|IO|Net|LWP|HTTP\w*|URI|Kernel|Process|Open3|Fiddle|FFI|ffi|syscall|qx|send|__send__|public_send|method|const_get|mail|curl\w*|passthru|proc_\w+|pcntl_\w+|file_get_contents|pipe|url|download\w*|shell\w*|binding|dlopen)\b|`|%x|\$\w+\s*\(|\$\{|&\s*[{$]/;

function count(pattern: RegExp, text: string): number {
  return text.match(new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`))?.length ?? 0;
}

function pythonReach(code: string): string | null {
  const statements = code.split(/[\n;]/);
  let imports = 0;
  for (const statement of statements) {
    const found = PYTHON_IMPORT.exec(statement);
    if (!found) continue;
    const modules = found[1] ? [found[1]] : found[2]!.split(",").map((part) => part.trim().split(/\s+/)[0]!);
    for (const module of modules) {
      const top = module.split(".")[0]!;
      if (!PYTHON_MODULES.has(top)) return `uses ${module}`;
    }
    imports++;
  }
  if (count(/\bimport\b/, code) !== imports) return "loads other code in a way later.dog can't follow";
  if (PYTHON_STARTS.test(code)) return "can start other programs";
  if (PYTHON_LOADS.test(code)) return "loads other code in a way later.dog can't follow";
  if (PYTHON_BUILDS.test(code)) return "runs code it builds while it runs";
  return null;
}

function javascriptReach(code: string): string | null {
  const modules = [...code.matchAll(JS_REQUIRE), ...code.matchAll(JS_IMPORT)].map((found) => found[2]!);
  for (const module of modules) if (!JS_MODULES.has(module)) return `uses ${module}`;
  if (count(/\brequire\b/, code) !== count(JS_REQUIRE, code)) return "loads other code in a way later.dog can't follow";
  if (count(/\bimport\b(?!\s*\.\s*meta\b)/, code) !== count(JS_IMPORT, code)) return "loads other code in a way later.dog can't follow";
  if (JS_NETWORK.test(code)) return "can reach the internet";
  if (JS_STARTS.test(code)) return "can start other programs";
  if (JS_BUILDS.test(code) || JS_COMPUTED_KEY.test(code)) return "runs code it builds while it runs";
  return null;
}

const JXA_BUILDS = /\b(?:eval|Function|constructor|Library)\b|\bApplication\s*\((?!\s*(["'])[^"'\\]*\1\s*\))/;
const APPLESCRIPT_BUILDS = /«|\b(?:application|app)\s*\(|\btell\s+(?:application|app)\s+(?!"|id\s+")/i;

export function scriptReach(javascript: boolean, code: string): string | null {
  return (javascript ? JXA_BUILDS : APPLESCRIPT_BUILDS).test(code.normalize("NFKC")) ? "picks what it talks to while it runs" : null;
}

export function codeReach(language: CodeLanguage, source: string): string | null {
  const code = source.normalize("NFKC");
  if (language === "Python") return pythonReach(code);
  if (language === "JavaScript") return javascriptReach(code);
  return OTHER_REACHES.test(code) ? "uses words later.dog can't rule out" : null;
}
