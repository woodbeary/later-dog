export const nodeEsmBuild = {
  bundle: true,
  platform: "node",
  target: "node20",
  format: "esm",
  allowOverwrite: true,
  logLevel: "info",
  metafile: true,
  define: { "process.env.WS_NO_BUFFER_UTIL": '"1"', "process.env.WS_NO_UTF_8_VALIDATE": '"1"' },
  banner: {
    js: 'import { createRequire as __laterdogCreateRequire } from "node:module"; const require = __laterdogCreateRequire(import.meta.url);',
  },
};
