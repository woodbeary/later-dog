import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { copyFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { codexHome } from "../drivers/codex-identity.ts";
import type { McpServerSpec, TurnImageInput } from "../contracts.ts";
import { mcpStdioServer } from "../mcp-gate-config.ts";
import { SPAWNED_PROXIES } from "../proxy-paths.ts";
import { ChangedCodexCheckpoint, codexCheckpoint } from "./codex-checkpoint.ts";
import { codexExternalAccount } from "./codex-external-auth.ts";
import { writeCodexFullAccessRules } from "./codex-full-access-rules.ts";
import { MissingCodexSession, validatedCodexRollout } from "./codex-rollout.ts";
import { dogFiles } from "./dog-mounts.ts";
import { withinOr } from "./kept-answers.ts";
import { MountDown } from "./mount-guard.ts";
import { ownChatFolderStandIn } from "./chat-folder-on-computer.ts";
import { MOUNTED_FOLDER_ANSWER_MS } from "./mounted-folder-gate.ts";
import { botFolderPresent, botFolderRoot, engineCliPackage, REMOTE_ENGINE_BASE, type EngineOpener, type PlacedEnginePlan } from "./engine-placement.ts";
import type { StdioSpec } from "./engine-remote.ts";

const quoted = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;

export type CodexWorkspaceCheck = "inside" | "outside" | "unanswered";
export const CODEX_FOLDER_OUTSIDE = "this working folder is outside the dog's cloud workspace";
export const CODEX_FOLDER_UNANSWERED = "this dog's folder did not answer in time";

export function codexNotPlaced(stay: string | undefined, unavailable: string | undefined): string {
  const why = stay ? `${stay[0]!.toUpperCase()}${stay.slice(1)}.` : unavailable ?? "The selected session could not be placed.";
  return `Codex could not start on this dog's computer. ${why} No prompt was sent.`;
}

export async function codexComputerWorkspace(dataDir: string, bot: string, thread: string, cwd: string, waitMs = MOUNTED_FOLDER_ANSWER_MS): Promise<CodexWorkspaceCheck> {
  if (![bot, thread].every(value => /^[\w-]{1,128}$/.test(value))) return "outside";
  const data = resolve(dataDir);
  const folder = resolve(cwd);
  const owned = [join(data, "workspaces", bot), join(data, "task-workspaces", bot, thread)].some(root => {
    const rel = relative(root, folder);
    return rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel);
  });
  if (!owned) return "outside";
  const real = await withinOr<string | null | undefined>(dogFiles.realpath(folder).then(
    (path) => path,
    (error: unknown) => error instanceof MountDown ? null : ownChatFolderStandIn(dataDir, bot, thread, folder, error)), waitMs, () => null);
  if (real === null) return "unanswered";
  try { return real !== undefined && real === join(realpathSync(data), relative(data, folder)) ? "inside" : "outside"; }
  catch { return "outside"; }
}

export interface CodexPlacement {
  dataDir: string; botId: string; threadId: string; instanceId: string; cli: string; cwd: string;
  env: NodeJS.ProcessEnv; cursor?: string; opener: EngineOpener; guardShell: boolean;
  required?: boolean; images?: TurnImageInput[]; fresh?: boolean; fullAccess?: boolean;
  refresh(): Promise<unknown>;
  recover?(cursor: string): Promise<{ name: string; bytes: Buffer } | null>;
}

async function placeRecoveredRollout(home: string, cursor: string, rollout: { name: string; bytes: Buffer }): Promise<string | null> {
  try { validatedCodexRollout(rollout.name, cursor); } catch { return null; }
  const first = rollout.bytes.subarray(0, Math.max(0, rollout.bytes.indexOf(10))).toString("utf8");
  try { if (JSON.parse(first)?.payload?.id !== cursor) return null; } catch { return null; }
  const target = join(home, "sessions", rollout.name);
  if (existsSync(target)) return null;
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  writeFileSync(target, rollout.bytes, { mode: 0o600, flag: "wx" });
  return target;
}

export async function planCodexRemote(input: CodexPlacement) {
  const home = codexHome(input.env);
  if (!home) return { stay: "no selected account directory" } as const;
  const readAuth = () => JSON.parse(readFileSync(join(home, "auth.json"), "utf8"));
  let accountId: string;
  try { accountId = readAuth().tokens.account_id; } catch { return { stay: "no native Codex sign-in to lend" } as const; }
  if (typeof accountId !== "string" || !accountId) return { stay: "no selected native account" } as const;
  const binding = codexCheckpoint(input.dataDir, home, input.botId, input.threadId, input.instanceId, accountId);
  let bound: Awaited<ReturnType<typeof binding.lookup>> = null;
  if (input.cursor && !input.required) {
    try { bound = await binding.lookup(input.cursor); }
    catch (error) { if (!(error instanceof ChangedCodexCheckpoint) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    if (!bound) return { stay: "saving the current native session on the home before moving it", binding } as const;
  }
  const cli = engineCliPackage(input.cli, input.env.PATH, "@openai/codex");
  if (!cli) return { stay: "the selected Codex CLI package could not be identified" } as const;
  const cwd = resolve(input.cwd);
  const botFolder = botFolderPresent(input.dataDir, input.botId);
  const workspace = await codexComputerWorkspace(input.dataDir, input.botId, input.threadId, cwd);
  if (workspace === "unanswered") return { stay: CODEX_FOLDER_UNANSWERED } as const;
  if (workspace === "outside") return { stay: CODEX_FOLDER_OUTSIDE } as const;
  let fresh = false;
  if (input.cursor && input.required && input.fresh) fresh = true;
  else if (input.cursor && input.required) {
    try { bound = await binding.bindSaved(input.cursor, cwd); }
    catch (error) {
      if (!(error instanceof MissingCodexSession)) throw error;
      const recovered = await input.recover?.(input.cursor).catch(() => null);
      const placed = recovered ? await placeRecoveredRollout(home, input.cursor, recovered) : null;
      if (placed) {
        try { bound = await binding.bindSaved(input.cursor, cwd); }
        catch { rmSync(placed, { force: true }); fresh = true; }
      } else fresh = true;
    }
  }
  const run = randomUUID();
  const remoteBase = input.opener.remoteBase ?? REMOTE_ENGINE_BASE;
  const stagingDir = join(input.dataDir, "engine-launch", run);
  const sessions = join(stagingDir, "sessions");
  const socketPath = `${remoteBase}/run/${run}.sock`;
  const bin = `${remoteBase}/cli/codex-${cli.version}/node_modules/.bin`;
  const proxyEnv = Object.fromEntries(Object.entries(input.env).filter((e): e is [string, string] =>
    ["PATH", "HOME", "LANG", "LC_ALL", "TMPDIR", "TZ"].includes(e[0]) && typeof e[1] === "string"));
  const hookEnv = { ...proxyEnv, LATERDOG_HOOK_URL: input.env.LATERDOG_HOOK_URL ?? "", LATERDOG_HOOK_TOKEN_FILE: input.env.LATERDOG_HOOK_TOKEN_FILE ?? "", LATERDOG_REQUIRE_HOOK_REPLY: "1" };
  const mcp: Record<string, StdioSpec> = Object.create(null);
  const configFiles = ["config.toml"];
  const tz = proxyEnv.TZ?.trim();
  const plan: PlacedEnginePlan = {
    cli, threadId: input.threadId, stagingDir, mkdirs: [cwd, sessions],
    launch: {
      cli: `${bin}/codex`, args: [], cwd, env: { PATH: `${bin}:/usr/local/bin:/usr/bin:/bin`, HOME: "/home/dog", CODEX_HOME: stagingDir, ...(tz ? { TZ: tz } : {}) },
      roots: [{ id: "workspace", path: cwd, writable: true, streamedTree: input.required }, { id: "config", path: stagingDir, writable: false, files: configFiles }, { id: "sessions", path: sessions, writable: true, transcript: true, files: bound ? [bound.path] : [] }],
      outputIds: ["workspace", "sessions"], requireCompleteCheckpoint: true, ephemeralCodexHome: stagingDir, mcp, hookEnv, proxyEnv,
      hooks: input.guardShell ? [`${quoted(process.execPath)} ${quoted(SPAWNED_PROXIES.hook)}`] : [],
      socketPath, stateFile: `${remoteBase}/state/${binding.key}.json`, lockFile: `${remoteBase}/locks/${binding.key}.lock`,
    },
  };
  const botRoot = botFolderRoot(input.dataDir, input.botId, cwd, home, stagingDir, await botFolder);
  if (botRoot) {
    plan.launch.roots.push(botRoot);
    plan.mkdirs.push(botRoot.path);
  }
  const imagePaths: string[] = [];
  try {
    mkdirSync(sessions, { recursive: true, mode: 0o700 });
    writeFileSync(join(stagingDir, "config.toml"), 'cli_auth_credentials_store = "ephemeral"\n', { mode: 0o600 });
    if (input.fullAccess) configFiles.push(writeCodexFullAccessRules(stagingDir));
    if (input.images?.length) {
      const root = { id: "images", path: join(stagingDir, "images"), writable: false, readOnly: true, files: [] as string[] };
      mkdirSync(root.path, { mode: 0o700 });
      for (const [index, image] of input.images.entries()) {
        const extension = { "image/png": "png", "image/jpeg": "jpeg", "image/webp": "webp", "image/gif": "gif" }[image.mime];
        const source = lstatSync(image.path);
        if (!extension || !source.isFile() || source.size !== image.bytes) throw new Error("The selected image attachment has changed.");
        const name = `${index}.${extension}`;
        const path = join(root.path, name);
        await copyFile(image.path, path);
        root.files.push(name);
        imagePaths.push(path);
      }
      plan.launch.roots.push(root);
      plan.mkdirs.push(root.path);
    }
    if (bound && input.cursor) await binding.stage(input.cursor, sessions, bound);
  } catch (error) { rmSync(stagingDir, { recursive: true, force: true }); throw error; }
  let selectedPath: string | undefined;
  let published: { path: string; hash: string } | null = bound;
  return {
    plan, binding, imagePaths, fresh,
    selectedRollout(cursor: string, nativePath: string) {
      const name = validatedCodexRollout(relative(sessions, nativePath), cursor);
      if (nativePath !== join(sessions, name)) throw new Error("The native Codex checkpoint path is not canonical.");
      if (bound && (cursor !== input.cursor || name !== bound.path)) throw new Error("The resumed native Codex thread did not match its selected checkpoint.");
      selectedPath = name;
      return { name, needsSelection: !bound };
    },
    account: codexExternalAccount(accountId, { read: async () => readAuth(), refresh: async () => { await input.refresh(); return readAuth(); } }),
    proxy(name: string, server: McpServerSpec): McpServerSpec {
      const spec = mcpStdioServer(server, { sourceEnv: input.env });
      if (!spec) throw new Error("The selected Codex tool could not be mounted through the home.");
      mcp[name] = spec;
      return { command: "node", args: [input.opener.proxyPath, "mcp", socketPath, name], env: {} };
    },
    async publish(cursor: string, nativePath: string, turnId: string) {
      const name = relative(sessions, nativePath);
      if (!existsSync(sessions)) throw new Error("The Codex session did not reach the home.");
      if (name !== selectedPath) throw new Error("The native Codex thread changed its selected checkpoint.");
      published = await binding.publish(cursor, sessions, name, published, turnId);
    },
    staysWarm(): string | null {
      if (!plan.launch.workFolders?.length) return "its computer does not refresh the working folders before each message";
      try { if (readAuth().tokens.account_id !== accountId) return "the selected Codex account changed"; }
      catch { return "the native Codex sign-in is unavailable"; }
      return null;
    },
  } as const;
}
