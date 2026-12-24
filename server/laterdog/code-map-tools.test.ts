import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { availableTools, catalogProfileFromEnv, CODE_MAP_TOOL_NAMES } from "../drivers/agents-catalog.ts";
import { callTool, toolCallContextFromEnv } from "../drivers/agents-call.ts";
import type { json } from "../harness/http.ts";
import type { BotRecord } from "../store.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import {
  CODE_MAP_GUEST, CODE_MAP_OFF, CODE_MAP_OUTSIDE, CODE_MAP_PATH, installCodeMap, NOTHING_LOOKED_UP, type CodeMapDeps,
} from "./code-map-tools.ts";
import { indexRepository, NO_INDEX, STALE_WARNING } from "./code-map.ts";

const scratch: string[] = [];
const folder = (name: string) => {
  const made = realpathSync(mkdtempSync(join(tmpdir(), `code-map-tools-${name}-`)));
  scratch.push(made);
  return made;
};
afterAll(async () => {
  for (const path of scratch) await removeTempDir(path);
});

const write = (root: string, files: Record<string, string>) => {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
};
const git = (root: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd: root, encoding: "utf8" });
const commit = (root: string, message: string) => {
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", message);
  return git(root, "rev-parse", "HEAD").trim();
};
const repository = (files: Record<string, string>, at = folder("repo")) => {
  mkdirSync(at, { recursive: true });
  git(at, "init", "-q");
  write(at, files);
  commit(at, "one");
  return at;
};

const BARK = {
  "src/bark.ts": "export function bark(times: number) {\n  return \"woof \".repeat(times);\n}\n",
  "src/kennel.ts": 'import { bark } from "./bark";\nexport function morning() {\n  return bark(3);\n}\n',
  "src/bark.test.ts": 'import { bark } from "./bark";\nbark(1);\n',
};
const PURR = { "src/purr.ts": "export function purrSecretly() {\n  return 1;\n}\n" };

interface Reply { status: number; body: { text?: string; error?: string } }

function server(folders: Record<string, string[]>, options: Partial<CodeMapDeps> = {}) {
  const dataDir = options.dataDir ?? folder("home");
  const installed = installCodeMap({
    dataDir,
    enabled: () => true,
    active: () => true,
    guestDriven: () => false,
    owns: (botId, threadId) => threadId === `${botId}-chat`,
    folders: (botId) => folders[botId] ?? [],
    ...options,
  });
  const call = async (botId: string, action: string, input: Record<string, unknown> = {}, threadId = `${botId}-chat`): Promise<Reply> => {
    let sent: Reply | undefined;
    await installed.route({
      req: new PassThrough() as unknown as IncomingMessage,
      res: {} as ServerResponse,
      url: new URL(`http://local${CODE_MAP_PATH}`),
      path: CODE_MAP_PATH,
      method: "POST",
      json: ((_res: ServerResponse, status: number, body: Reply["body"]) => { sent = { status, body }; }) as typeof json,
      sender: { id: botId, name: botId } as BotRecord,
      threadId,
      capability: {},
      readBody: async () => ({ action, input }),
    });
    return sent!;
  };
  const text = async (botId: string, action: string, input: Record<string, unknown> = {}) => {
    const reply = await call(botId, action, input);
    expect(reply.status, reply.body.error).toBe(200);
    return reply.body.text!;
  };
  return { ...installed, call, text, dataDir };
}

describe("the code map tools on a fixture repository", () => {
  let root: string;
  let head: string;

  beforeAll(() => {
    root = repository(BARK);
    head = git(root, "rev-parse", "HEAD").trim();
  });

  it("indexes on first use and answers symbol, caller and impact questions", async () => {
    const { text, dataDir } = server({ dog: [root] });
    expect(existsSync(join(dataDir, "code-map"))).toBe(false);

    const symbol = await text("dog", "cg_symbol", { name: "bark" });
    expect(existsSync(join(dataDir, "code-map"))).toBe(true);
    expect(symbol).toBe([
      `Code map of ${root} at ${head.slice(0, 10)}. Paths are from that folder.`,
      "src/bark.ts:1-3 function exported bark | export function bark(times: number)",
    ].join("\n"));

    const callers = await text("dog", "cg_callers", { symbol: "bark" });
    expect(callers).toContain("Callers (2):");
    expect(callers).toContain("src/kennel.ts:3 morning [depth 1, likely]");

    const impact = await text("dog", "cg_impact", { files: [join(root, "src/bark.ts")] });
    expect(impact).toContain("Changed: src/bark.ts");
    expect(impact).toContain("Files that depend on them (distance): src/kennel.ts (1)");
    expect(impact).toContain("Exports touched: src/bark.ts: bark");
    expect(impact).toContain("Tests to run: src/bark.test.ts");

    const file = await text("dog", "cg_symbol", { file: "src/kennel.ts" });
    expect(file).toContain("Imports: src/bark.ts");
  });

  it("does not call a change safe when none of what was named is in the index", async () => {
    const { text } = server({ dog: [root] });
    const impact = await text("dog", "cg_impact", { symbols: ["growl"] });
    expect(impact).toContain("Not in the index: growl");
    expect(impact).toContain(NOTHING_LOOKED_UP);
    expect(impact).not.toContain("Nothing else in the index depends on them.");
  });

  it("says how many a cut list holds", async () => {
    const many = Array.from({ length: 30 }, (_, index) => index);
    const wide = repository({
      "src/bone.ts": "export const bone = 1;\n",
      ...Object.fromEntries(many.map((index) => [`src/dig${index}.ts`, 'import { bone } from "./bone";\nexport const dug = bone;\n'])),
    });
    const { text } = server({ dog: [wide] });
    expect(await text("dog", "cg_symbol", { file: "src/bone.ts" })).toContain("Imported by (25 of 30): ");
    const gone = await text("dog", "cg_impact", { files: many.map((index) => `src/gone${index}.ts`) });
    expect(gone).toContain("Not in the index (25 of 30): ");
    expect(await text("dog", "cg_impact", { files: many.map((index) => `src/dig${index}.ts`) })).toContain("Changed (25 of 30): ");
  });

  it("says to use normal search where there is no repository to index", async () => {
    const plain = folder("plain");
    write(plain, { "a.ts": "export const a = 1;\n" });
    const { call, text, dataDir } = server({ dog: [plain] });
    expect(await text("dog", "cg_symbol", { name: "a" })).toContain(NO_INDEX);
    expect((await call("dog", "cg_symbol", { name: "a", folder: "missing" })).status).toBe(403);
    expect(existsSync(join(dataDir, "code-map"))).toBe(false);
  });

  it("does not make the dog wait for a slow first index", async () => {
    const { text, settled } = server({ dog: [root] }, { firstIndexWaitMs: 0 });
    expect(await text("dog", "cg_symbol", { name: "bark" })).toBe(`${NO_INDEX} for now: the index is still being built. Ask again in a minute.`);
    await settled();
    expect(await text("dog", "cg_symbol", { name: "bark" })).toContain("src/bark.ts:1-3");
  });
});

describe("what one dog can reach of another's repository", () => {
  let mine: string;
  let theirs: string;

  beforeAll(() => {
    mine = repository(BARK);
    theirs = repository(PURR);
  });

  it("refuses a folder, a file path or a link that leads outside its own folders, even once indexed", async () => {
    symlinkSync(theirs, join(mine, "shortcut"));
    const { call, text } = server({ me: [mine], them: [theirs] });
    expect(await text("them", "cg_symbol", { name: "purrSecretly" })).toContain("src/purr.ts:1-3");

    for (const input of [
      { name: "purrSecretly", folder: theirs },
      { name: "purrSecretly", folder: "shortcut" },
      { name: "purrSecretly", folder: join("..", theirs.split("/").pop()!) },
      { file: join(theirs, "src/purr.ts") },
      { name: "purrSecretly", folder: join(theirs, "no-such-folder") },
    ]) {
      expect(await call("me", "cg_symbol", input), JSON.stringify(input)).toEqual({ status: 403, body: { error: CODE_MAP_OUTSIDE } });
    }
    const own = await text("me", "cg_symbol", { name: "purrSecretly" });
    expect(own).toContain("no symbol by that name in the index, use normal search");
    expect(own).not.toContain("purr.ts");
    expect(await text("me", "cg_symbol", { file: "../" + theirs.split("/").pop() + "/src/purr.ts" })).toContain("that file is not in the index");
  });

  it("does not index what a folder was swapped to lead to while a refresh was starting", async () => {
    const swapped = repository(BARK);
    const { text, settled } = server({ dog: [swapped] });
    await text("dog", "cg_symbol", { name: "bark" });
    write(swapped, { "src/howl.ts": "export function howl() {}\n" });
    commit(swapped, "two");
    await text("dog", "cg_symbol", { name: "bark" });

    const aside = `${swapped}-aside`;
    renameSync(swapped, aside);
    symlinkSync(theirs, swapped);
    await settled();
    rmSync(swapped);
    renameSync(aside, swapped);

    const answer = await text("dog", "cg_symbol", { name: "purrSecretly" });
    expect(answer).toContain("no symbol by that name");
    expect(answer).not.toContain("purr.ts");
  });

  it("refuses to index a path that is a link when told to take it exactly", async () => {
    const link = join(folder("links"), "link");
    symlinkSync(theirs, link);
    const home = folder("home");
    await expect(indexRepository({ home, repository: "linked", root: link, exact: true })).rejects.toThrow("leads somewhere else");
    await expect(indexRepository({ home, repository: "linked", root: link })).resolves.toMatchObject({ files: 1 });
  });

  it("finds a file named through a linked path to its own folder", async () => {
    const link = join(folder("links"), "mine");
    symlinkSync(mine, link);
    const { text } = server({ dog: [link] });
    expect(await text("dog", "cg_impact", { files: [join(link, "src/bark.ts")] })).toContain("Changed: src/bark.ts");
    expect(await text("dog", "cg_symbol", { file: join(link, "src/kennel.ts") })).toContain("Imports: src/bark.ts");
  });

  it("maps only the part of a repository a dog's folder covers", async () => {
    const whole = repository({ "open/shown.ts": "export function shown() {}\n", "private/hidden.ts": "export function hidden() {}\n" });
    const { call, text } = server({ dog: [join(whole, "open")] });
    expect(await text("dog", "cg_symbol", { name: "shown" })).toContain("shown.ts:1-1");
    const hidden = await text("dog", "cg_symbol", { name: "hidden" });
    expect(hidden).toContain("no symbol by that name");
    expect(hidden).not.toContain("hidden.ts");
    expect((await call("dog", "cg_symbol", { name: "hidden", folder: whole })).status).toBe(403);
  });

  it("serves a repository kept inside a dog's folder", async () => {
    const workspace = folder("workspace");
    repository(BARK, join(workspace, "cloned"));
    const { text } = server({ dog: [workspace] });
    expect(await text("dog", "cg_symbol", { name: "bark" })).toContain(NO_INDEX);
    expect(await text("dog", "cg_symbol", { name: "bark", folder: "cloned" })).toContain("src/bark.ts:1-3");
  });

  it("answers no one outside a conversation the dog owns, a guest turn, or with the switch off", async () => {
    let on = true;
    let guest = false;
    let live = true;
    const { call, dataDir } = server({ me: [mine] }, { enabled: () => on, guestDriven: () => guest, active: () => live });
    expect((await call("me", "cg_symbol", { name: "bark" }, "them-chat")).status).toBe(403);
    guest = true;
    expect(await call("me", "cg_symbol", { name: "bark" })).toEqual({ status: 403, body: { error: CODE_MAP_GUEST } });
    guest = false;
    on = false;
    expect(await call("me", "cg_symbol", { name: "bark" })).toEqual({ status: 403, body: { error: CODE_MAP_OFF } });
    on = true;
    live = false;
    expect((await call("me", "cg_symbol", { name: "bark" })).status).toBe(401);
    expect(existsSync(join(dataDir, "code-map"))).toBe(false);
  });

  it("refuses a request it does not understand", async () => {
    const { call } = server({ me: [mine] });
    expect((await call("me", "cg_symbol", {})).status).toBe(400);
    expect((await call("me", "cg_impact", {})).status).toBe(400);
    expect((await call("me", "cg_callers", { symbol: "bark", depth: 9 })).status).toBe(400);
    expect((await call("me", "cg_symbol", { name: "bark", home: "/" })).status).toBe(400);
    expect((await call("me", "cg_delete", {})).status).toBe(400);
  });
});

describe("an index that has fallen behind", () => {
  it("warns about a different commit, then answers from the refreshed index", async () => {
    const root = repository(BARK);
    const first = git(root, "rev-parse", "HEAD").trim();
    const { text, settled } = server({ dog: [root] });
    await text("dog", "cg_symbol", { name: "bark" });

    write(root, { "src/howl.ts": "export function howl() {}\n" });
    const second = commit(root, "two");
    const behind = await text("dog", "cg_symbol", { name: "bark" });
    expect(behind).toContain(`Warning: the repository is now at commit ${second.slice(0, 10)}, and this index is from ${first.slice(0, 10)}.`);
    expect(behind).toContain(`Warning: ${STALE_WARNING}.`);

    await settled();
    const fresh = await text("dog", "cg_symbol", { name: "howl" });
    expect(fresh).toContain("src/howl.ts:1-1");
    expect(fresh).toContain(`at ${second.slice(0, 10)}.`);
    expect(fresh).not.toContain("Warning");
  });

  it("warns about uncommitted changes without claiming the commit moved", async () => {
    const root = repository(BARK);
    const { text, settled } = server({ dog: [root] });
    await text("dog", "cg_symbol", { name: "bark" });
    write(root, { "src/bark.ts": "\n\nexport function bark() {}\n" });
    const behind = await text("dog", "cg_symbol", { name: "bark" });
    expect(behind).toContain(`Warning: ${STALE_WARNING}.`);
    expect(behind).not.toContain("is now at commit");
    await settled();
    const fresh = await text("dog", "cg_symbol", { name: "bark" });
    expect(fresh).toContain("with uncommitted changes");
    expect(fresh).toContain("src/bark.ts:3-3");
    expect(fresh).not.toContain("Warning");
  });
});

describe("the code map switch", () => {
  it("lists the three tools only when on, and leaves every other tool as it was", () => {
    const off = availableTools(catalogProfileFromEnv({ LATERDOG_BOT_ID: "b" }));
    const on = availableTools(catalogProfileFromEnv({ LATERDOG_BOT_ID: "b", LATERDOG_CODE_MAP: "1" }));
    expect(off.filter((tool) => CODE_MAP_TOOL_NAMES.has(tool.name))).toEqual([]);
    expect(on.filter((tool) => CODE_MAP_TOOL_NAMES.has(tool.name)).map((tool) => [tool.name, (tool as { annotations?: { readOnlyHint?: boolean } }).annotations?.readOnlyHint]))
      .toEqual([["cg_symbol", true], ["cg_callers", true], ["cg_impact", true]]);
    expect(JSON.stringify(on.filter((tool) => !CODE_MAP_TOOL_NAMES.has(tool.name)))).toBe(JSON.stringify(off));
  });

  it("sends a call to the code map route and passes its answer on", async () => {
    const sent: unknown[] = [];
    const context = toolCallContextFromEnv({ LATERDOG_BOT_ID: "b", LATERDOG_THREAD_ID: "t" });
    context.client = { ...context.client, apiResponse: async (path, init) => {
      sent.push({ path, body: JSON.parse(String(init?.body)) });
      return sent.length === 1 ? { ok: true, status: 200, body: { text: "found" } } : { ok: false, status: 403, body: { error: CODE_MAP_OUTSIDE } };
    } };
    expect(await callTool("cg_symbol", { name: "a" }, context)).toEqual({ text: "found" });
    expect(await callTool("cg_impact", { files: ["a.ts"] }, context)).toEqual({ text: CODE_MAP_OUTSIDE, isError: true });
    expect(sent).toEqual([
      { path: "/api/internal/code-map", body: { action: "cg_symbol", input: { name: "a" } } },
      { path: "/api/internal/code-map", body: { action: "cg_impact", input: { files: ["a.ts"] } } },
    ]);
  });
});
