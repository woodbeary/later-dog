import { build } from "esbuild";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { ARCHIVE_CAPABILITY, MESSAGES_LATER_CAPABILITY, MESSAGES_REBUILD_CAPABILITY, WORK_FOLDER_PROGRAMS } from "../deploy/laterdog/home/runtime/archive-capability.mjs";
import { nodeEsmBuild } from "./node-esm-build.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const server = join(root, "server");

const yamlEsmPlugin = {
  name: "yaml-esm",
  setup(build) {
    build.onResolve({ filter: /^yaml$/ }, () => ({
      path: join(root, "node_modules", "yaml", "browser", "index.js"),
    }));
  },
};

const ENTRY_POINTS = [
  "laterdog/main.ts",
  "laterdog/mcp.ts",
  "laterdog/bridge.ts",
  "index.ts",
  "message-search.worker.ts",
  "laterdog/messages-rebuild.worker.ts",
  "laterdog/window-chat-reader.worker.ts",
  "skills-prompt.worker.ts",
  "skills.worker.ts",
  "laterdog.ts",
  "pair-cli.ts",
  "workspace-backup.worker.ts",
  "laterdog/disk-walk.ts",
  "laterdog/code-map-indexer.ts",
  "cloud-home-start.ts",
  "server-launcher.ts",
  "proxy-paths.ts",
  "local-computer.ts",
  "local-computer-proxy.ts",
  "hooks/laterdog-hook.ts",
  "laterdog/shared-clone-cli.ts",
  "container-mcp.ts",
  "vps-container-mcp.ts",
  "permission-proxy.ts",
  "connector-proxy.ts",
  "mcp-gate.ts",
  "mcp-remote-proxy.ts",
  "harness-mcp-proxy.ts",
  "drivers/agents-proxy.ts",
  "work-folder-mount-service.ts",
  "laterdog/engine-folder-cli.ts",
  "laterdog/engine-relay.ts",
  "laterdog/engine-proxy.ts",
  "laterdog/egress-local.ts",
  "laterdog/provider-guest.ts",
  "laterdog/code-map-indexer.ts",
];

async function selfContained(options) {
  const { metafile } = await build(options);
  const outside = Object.values(metafile.outputs).flatMap(output => output.imports)
    .filter(wanted => wanted.external && !isBuiltin(wanted.path) && !options.external?.includes(wanted.path)).map(wanted => wanted.path);
  if (outside.length) throw new Error(`the server bundle would load ${[...new Set(outside)].join(", ")} from whatever folder holds it on the machine`);
}

await selfContained({
  ...nodeEsmBuild,
  entryPoints: ENTRY_POINTS.map((entry) => join(server, entry)),
  outbase: server,
  outdir: join(root, "dist-server"),
  plugins: [yamlEsmPlugin],
});

await selfContained({
  ...nodeEsmBuild,
  entryPoints: [join(root, "scripts", "mcp-server.ts")],
  outfile: join(root, "dist-server", "mcp-server.js"),
});

if (existsSync(join(root, "enterprise", "server", "index.ts"))) {
  await selfContained({
    ...nodeEsmBuild,
    entryPoints: [join(root, "enterprise", "server", "index.ts")],
    outfile: join(root, "dist-server", "enterprise", "server", "index.js"),
  });
  copyFileSync(join(root, "enterprise", "LICENSE"), join(root, "dist-server", "enterprise", "LICENSE"));
}

const bundleHash = name => createHash("sha256").update(readFileSync(join(root, "dist-server", name))).digest("hex");
writeFileSync(join(root, "dist-server", "cloud-home-capabilities.json"), JSON.stringify({
  logArchive: ARCHIVE_CAPABILITY,
  messagesLater: MESSAGES_LATER_CAPABILITY,
  messagesRebuild: MESSAGES_REBUILD_CAPABILITY,
  workFolders: 1,
  workFolderHashes: Object.fromEntries(WORK_FOLDER_PROGRAMS.map(name => [name, bundleHash(name)])),
  launcherSha256: bundleHash("cloud-home-start.js"),
  indexSha256: bundleHash("index.js"),
}));

copyFileSync(join(root, "scripts", "desktop-server-entry.mjs"), join(root, "dist-server", "desktop-entry.mjs"));

const catalogSnapshot = join(root, "dist-server", "model-catalog", "models-dev.snapshot.json");
mkdirSync(dirname(catalogSnapshot), { recursive: true });
copyFileSync(join(server, "model-catalog", "models-dev.snapshot.json"), catalogSnapshot);

const piMcpExtSrc = join(server, "drivers", "pi-mcp-extension.ts");
const piMcpExtDest = join(root, "dist-server", "drivers", "pi-mcp-extension.ts");
mkdirSync(dirname(piMcpExtDest), { recursive: true });
await selfContained({ ...nodeEsmBuild, entryPoints: [piMcpExtSrc], outfile: piMcpExtDest,
  target: "node24", external: ["typebox"], });

copyFileSync(join(server, "laterdog", "codex-computer-guard.cjs"), join(root, "dist-server", "laterdog", "codex-computer-guard.cjs"));
