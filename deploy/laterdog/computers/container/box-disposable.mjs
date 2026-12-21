export const DISPOSABLE_KEEP_MARKER = ".laterdog-keep";

export const HOME_CACHE_DIRS = [
  ".npm/_cacache",
  ".npm/_logs",
  ".npm/_npx",
  ".local/share/pnpm/store",
  ".pnpm-store",
  ".pnpm-state",
  ".cargo/registry/cache",
  ".cargo/registry/src",
  ".cargo/git/checkouts",
  ".rustup/downloads",
  ".rustup/tmp",
  ".cache/pip",
  ".cache/uv",
  ".cache/yarn",
  ".cache/go-build",
  ".cache/node",
  ".cache/ms-playwright-temp",
  ".cache/bazel",
  ".cache/turbo",
  ".cache/typescript",
  ".cache/wrangler",
  ".cache/esbuild",
  ".cache/swc",
  ".cache/chromium",
  ".cache/fontconfig",
  ".cache/mesa_shader_cache",
  ".cache/laterdog-apt",
  ".wrangler/tmp",
];

export const PROJECT_CACHE_DIRS = [
  ".wrangler/tmp",
  ".next/cache",
  ".turbo/cache",
  "node_modules/.cache",
  "node_modules/.vite",
  "target/debug/incremental",
  "target/release/incremental",
  "target/doc",
];

export const DISPOSABLE_DIR_NAMES = [
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
];

export const BROWSER_CORE_CACHE_NAMES = [
  "Cache",
  "Code Cache",
  "GPUCache",
  "GrShaderCache",
  "ShaderCache",
];

export const BROWSER_EXTRA_CACHE_NAMES = [
  "DawnGraphiteCache",
  "DawnWebGPUCache",
  "Crashpad",
];

export const BROWSER_SERVICE_WORKER_CACHE_DIRS = [
  "Service Worker/CacheStorage",
  "Service Worker/ScriptCache",
];

export const BROWSER_RECLAIM_NAMES = [
  ...BROWSER_CORE_CACHE_NAMES,
  ...BROWSER_EXTRA_CACHE_NAMES,
  "OptGuideOnDeviceModel",
  "CacheStorage",
  "ScriptCache",
];

export const PACK_TRANSIENT_EXCLUDES = [
  "home/.cache/laterdog-apt",
  "home/.cache/laterdog-apt.lock",
  ".Xauthority",
];

export const CACHE_PACK_EXCLUDES = [
  ...HOME_CACHE_DIRS.filter((dir) => dir !== ".cache/laterdog-apt").map((dir) => `home/${dir}`),
  ...PROJECT_CACHE_DIRS.filter((dir) => dir !== "target/doc"),
  ...DISPOSABLE_DIR_NAMES,
];

export const PACK_EXCLUDE_PATTERNS = [
  ...PACK_TRANSIENT_EXCLUDES,
  ...CACHE_PACK_EXCLUDES,
];

export const BROWSER_PROFILE_DIRS = ["chromium", "home/.config/chromium"];

export const BROWSER_PACK_EXCLUDES = [
  "Singleton*",
  ...[...BROWSER_CORE_CACHE_NAMES, ...BROWSER_EXTRA_CACHE_NAMES, ...BROWSER_SERVICE_WORKER_CACHE_DIRS].flatMap((name) => [name, `*/${name}`]),
];

export const dogPackExcludes = (dog) => [
  ...PACK_EXCLUDE_PATTERNS,
  ...BROWSER_PROFILE_DIRS.flatMap((root) => BROWSER_PACK_EXCLUDES.map((pattern) => `${dog}/${root}/${pattern}`)),
];

export const NOISE_ANYWHERE = [".cache", ".npm", "_cacache", ".pnpm-store", ...DISPOSABLE_DIR_NAMES];

export const NOISE_IN_HIDDEN_FOLDERS = ["run", "locks"];

export const NOISE_IN_BROWSER = [...BROWSER_CORE_CACHE_NAMES, ...BROWSER_EXTRA_CACHE_NAMES];
