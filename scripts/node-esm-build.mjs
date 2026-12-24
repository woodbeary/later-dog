export const nodeEsmBuild = {
  bundle: true,
  platform: "node",
  target: "node20",
  format: "esm",
  allowOverwrite: true,
  logLevel: "info",
  banner: {
    js: 'import { createRequire as __laterdogCreateRequire } from "node:module"; const require = __laterdogCreateRequire(import.meta.url);',
  },
};
