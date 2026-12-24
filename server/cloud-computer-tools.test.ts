import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "./config.ts";
import { UNSENT_NOTICE } from "./laterdog/unsent-notice.ts";
import { openUnansweredCommands, UNANSWERED_COMMAND_TEXT } from "./laterdog/unanswered-commands.ts";
import type { SecureFormDesk } from "./laterdog/secure-form.ts";
import type { Opened, Target } from "./laterdog/cloud-tabs.ts";
import type { TabListing, TabWatch } from "./laterdog/tab-keeper.ts";

const jpeg = "/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBT/wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwD8qqKKKAP/2Q==";
let server: Server;
let tools: typeof import("./cloud-computer-tools.ts");
let holdCommand = false;
let replyStatus = 200;
let commandReply: Record<string, unknown> = {};
let replyTo: ((command: string) => Record<string, unknown>) | undefined;
let commandStarted: (() => void) | undefined;
const calls: Array<{ path: string; body: any; authorization?: string }> = [];
const cfg: AppConfig = { box: { token: "synthetic-box-key" } } as AppConfig;

beforeAll(async () => {
  server = createServer(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    const path = req.url ?? "";
    calls.push({ path, body: body ? JSON.parse(body) : null, authorization: req.headers.authorization });
    if (path.endsWith("/commands")) {
      commandStarted?.();
      res.statusCode = replyStatus;
      if (!holdCommand) res.end(JSON.stringify(replyTo ? replyTo(JSON.parse(body).command) : commandReply));
      return;
    }
    if (path.includes("/artifacts?")) { res.end(Buffer.from(jpeg, "base64")); return; }
    res.writeHead(404); res.end();
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("fixture did not bind");
  vi.stubEnv("LATERDOG_BOX_API", `http://127.0.0.1:${address.port}`);
  vi.stubEnv("LATERDOG_CLOUD_BOAT_TOKEN", undefined);
  tools = await import("./cloud-computer-tools.ts");
});
beforeEach(() => { calls.length = 0; holdCommand = false; replyStatus = 200; commandStarted = undefined; replyTo = undefined; commandReply = { exitCode: 0, stdout: "captured", stderr: "" }; });
afterAll(async () => { vi.unstubAllEnvs(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });

const rpc = (request: unknown, gate: { held: boolean; blockedReason?: string } = { held: false }, signal = new AbortController().signal, secureForms?: SecureFormDesk, lookFirst?: (asked: { label: string; site: string }) => Promise<string | null>) => {
  let gated = 0;
  let checks = 0;
  const done = tools.cloudComputerRpc(request as never, {
    cfg, boxId: () => "bx_23456789", signal,
    gate: async () => { gated++; return gate; },
    assertActive: () => { checks++; },
    secureForms,
    ...(lookFirst ? { lookFirst } : {}),
  });
  return { done, gated: () => gated, checks: () => checks };
};

describe("an exec command whose answer never came", () => {
  it("is not sent again until the dog has been told it may have run", async () => {
    const commands = openUnansweredCommands(join(mkdtempSync(join(tmpdir(), "unanswered-exec-")), "unanswered-commands.json")).for("dog-1");
    const call = (signal = new AbortController().signal) => tools.cloudComputerRpc({ method: "tools/call", params: { name: "exec", arguments: { command: "./deploy.sh" } } }, {
      cfg, boxId: () => "bx_23456789", signal, gate: async () => ({ held: false }), assertActive: () => {}, commands,
    });
    holdCommand = true;
    const stop = new AbortController();
    commandStarted = () => stop.abort();
    await Promise.resolve(call(stop.signal)).catch(() => null);
    holdCommand = false;
    commandStarted = undefined;
    expect(await call()).toEqual({ isError: true, content: [{ type: "text", text: UNANSWERED_COMMAND_TEXT }] });
    expect(calls).toHaveLength(1);
    await call();
    expect(calls).toHaveLength(2);
    await call();
    expect(calls).toHaveLength(3);
  });

  it("is not left by a provider that refused the command before running it", async () => {
    const commands = openUnansweredCommands(join(mkdtempSync(join(tmpdir(), "unanswered-limit-")), "unanswered-commands.json")).for("dog-1");
    const call = () => tools.cloudComputerRpc({ method: "tools/call", params: { name: "exec", arguments: { command: "./deploy.sh" } } }, {
      cfg, boxId: () => "bx_23456789", signal: new AbortController().signal, gate: async () => ({ held: false }), assertActive: () => {}, commands,
    });
    replyStatus = 429;
    commandReply = { message: "Too many commands." };
    await call();
    await call();
    expect(calls).toHaveLength(2);
  });

  it("is not left when the provider could not be reached at all", async () => {
    const commands = openUnansweredCommands(join(mkdtempSync(join(tmpdir(), "unanswered-offline-")), "unanswered-commands.json")).for("dog-1");
    const call = () => Promise.resolve(tools.cloudComputerRpc({ method: "tools/call", params: { name: "exec", arguments: { command: "./deploy.sh" } } }, {
      cfg, boxId: () => "bx_23456789", signal: new AbortController().signal, gate: async () => ({ held: false }), assertActive: () => {}, commands,
    })).then(() => "answered", () => "failed");
    const closed = createServer();
    await new Promise<void>(resolve => closed.listen(0, "127.0.0.1", resolve));
    const { port } = closed.address() as { port: number };
    await new Promise<void>(resolve => closed.close(() => resolve()));
    const reachable = process.env.LATERDOG_BOX_API;
    vi.stubEnv("LATERDOG_BOX_API", `http://127.0.0.1:${port}`);
    try {
      expect(await call()).toBe("failed");
    } finally {
      vi.stubEnv("LATERDOG_BOX_API", reachable);
    }
    expect(await call()).toBe("answered");
    expect(calls).toHaveLength(1);
  });

  it("counts an answer the dog never got because it left while the folder was saved", async () => {
    const commands = openUnansweredCommands(join(mkdtempSync(join(tmpdir(), "unanswered-save-")), "unanswered-commands.json")).for("dog-1");
    const call = (save: () => Promise<void>, signal: AbortSignal) => tools.cloudComputerRpc({ method: "tools/call", params: { name: "exec", arguments: { command: "git push" } } }, {
      cfg, boxId: () => "bx_23456789", signal, gate: async () => ({ held: false }), assertActive: () => {}, commands,
      workingFolder: async () => ({ cwd: "/work", save }),
    });
    const gone = new AbortController();
    await call(async () => gone.abort(), gone.signal);
    expect(await call(async () => {}, new AbortController().signal)).toEqual({ isError: true, content: [{ type: "text", text: UNANSWERED_COMMAND_TEXT }] });
    expect(calls).toHaveLength(1);
  });
});

describe("an exec command after a restart set files aside", () => {
  it("tells a dog whose commands are on the box once, after the command's own output, and keeps the exit status", async () => {
    const home = mkdtempSync(join(tmpdir(), "unsent-exec-"));
    mkdirSync(join(home, "unsent-work"));
    writeFileSync(join(home, "unsent-work", "gen3-site-aaaaaaaa.txt"), "not saved\n");
    const screen = async (command: string) => {
      const out = spawnSync("bash", ["-c", command], { env: { ...process.env, HOME: home }, encoding: "utf8" });
      return { ok: out.status === 0, exitCode: out.status, stdout: out.stdout, stderr: out.stderr.slice(-4000) };
    };
    const answer = async () => {
      const result = await tools.cloudComputerRpc({ method: "tools/call", params: { name: "exec", arguments: { command: "head -c 9000 /dev/zero | tr '\\0' e >&2; echo hi; exit 7" } } }, {
        cfg, boxId: () => undefined, signal: new AbortController().signal, gate: async () => ({ held: false }), assertActive: () => {},
        screen, screenCommands: true,
      }) as { content: Array<{ text: string }> };
      return JSON.parse(result.content[0]!.text) as { exitCode: number; stdout: string; stderr: string };
    };
    const first = await answer();
    expect(first).toMatchObject({ exitCode: 7, stdout: "hi\n" });
    expect(first.stderr.endsWith(`e${UNSENT_NOTICE}\n`)).toBe(true);
    const second = await answer();
    expect(second).toMatchObject({ exitCode: 7, stdout: "hi\n" });
    expect(second.stderr).not.toContain(UNSENT_NOTICE);
    expect(calls).toHaveLength(0);
  });
});

describe("an exec command that leaves something running", () => {
  const markOf = (command: string) => /LATERDOG_EXEC_MARK=([0-9a-f]+)/.exec(command)?.[1] ?? "";
  const leaving = (exitCode: number, stderr = "") => (command: string) => {
    const mark = markOf(command);
    return { exitCode, stdout: "The new quiz is up\n", stderr: `${stderr}\n@@laterdog-left-running ${mark}@@\n4242\tpython3 arena.py serve\n4250\tcloudflared tunnel --url http://localhost:8000\n@@laterdog-left-running-end ${mark}@@\n` };
  };
  const call = (args: Record<string, unknown>, found: unknown[] = []) => tools.cloudComputerRpc({ method: "tools/call", params: { name: "exec", arguments: args } }, {
    cfg, boxId: () => "bx_23456789", signal: new AbortController().signal,
    gate: async () => ({ held: false }), assertActive: () => {},
    leftRunning: (entry) => { found.push(entry); },
  }) as Promise<{ isError?: boolean; content: Array<{ text: string }> }>;

  it("watches every exec command with its own mark and keeps the dog's command inside it", async () => {
    await call({ command: "cd ~/designarena && python3 arena.py up" });
    await call({ command: "true" });
    const [first, second] = calls.map((entry) => entry.body.command as string);
    expect(first).toContain("cd ~/designarena && python3 arena.py up");
    expect(first).toContain("exit $ld_rc");
    expect(markOf(first)).toMatch(/^[0-9a-f]{12}$/);
    expect(markOf(second)).not.toBe(markOf(first));
  });

  it("tells the dog what was left running, keeps the exit code and the command's own output, and reports it once", async () => {
    replyTo = leaving(0, "starting");
    const found: Array<{ via: string; computer: string; command: string; processes: unknown[] }> = [];
    const result = await call({ command: "cd ~/designarena && python3 arena.py up" }, found);
    expect(result.isError).toBe(false);
    const shown = JSON.parse(result.content[0].text);
    expect(shown).toMatchObject({ ok: true, exitCode: 0, stdout: "The new quiz is up\n", stderr: "starting" });
    expect(shown.left_running).toContain("python3 arena.py serve (pid 4242); cloudflared tunnel --url http://localhost:8000 (pid 4250)");
    expect(shown.left_running).toContain("run_on_computer");
    expect(found).toEqual([{ via: "exec", computer: "bx_23456789", command: "cd ~/designarena && python3 arena.py up", processes: [{ pid: 4242, command: "python3 arena.py serve" }, { pid: 4250, command: "cloudflared tunnel --url http://localhost:8000" }] }]);
  });

  it("keeps a failing exit code when something was left running", async () => {
    replyTo = leaving(3);
    const result = await call({ command: "./start.sh" });
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text)).toMatchObject({ ok: false, exitCode: 3, stderr: "" });
  });

  it("adds nothing when nothing was left running", async () => {
    commandReply = { exitCode: 0, stdout: "hi\n", stderr: "" };
    const found: unknown[] = [];
    const result = await call({ command: "echo hi" }, found);
    expect(JSON.parse(result.content[0].text)).toEqual({ ok: true, exitCode: 0, stdout: "hi\n", stderr: "" });
    expect(found).toEqual([]);
  });

  it("leaves commands on a screen the home runs itself unwatched", async () => {
    const seen: string[] = [];
    await tools.runCloudComputerTool(cfg, "fixture", "exec", { command: "echo hi" }, new AbortController().signal, undefined, undefined, async (command) => { seen.push(command); return { ok: true, exitCode: 0, stdout: "", stderr: "" }; });
    expect(seen).toEqual(["echo hi"]);
  });

  it("says no word about nohup or starting work in the background", () => {
    const exec = tools.CLOUD_COMPUTER_TOOLS.find((entry) => entry.name === "exec")!.description;
    expect(exec).not.toMatch(/nohup|in the background \(/);
    expect(exec).toContain("Something that must keep running after the call (a server, tunnel, watcher or preview link) goes through run_on_computer, which keeps the computer awake while it runs");
    expect(exec).toContain("what an exec command leaves running stops when the computer sleeps");
  });
});

describe("a dog's commands while its web traffic may leave through the Mac", () => {
  const today = `exec env -i HOME="$HOME" USER="\${USER:-$(id -un)}" LOGNAME="\${LOGNAME:-\${USER:-$(id -un)}}" PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" DISPLAY="\${DISPLAY:-:0}" XAUTHORITY="\${XAUTHORITY:-$HOME/.Xauthority}" XDG_RUNTIME_DIR="\${XDG_RUNTIME_DIR:-/run/user/$(id -u)}" DBUS_SESSION_BUS_ADDRESS="\${DBUS_SESSION_BUS_ADDRESS:-}" /bin/bash -c 'echo hi'`;
  const proxyFor = async () => (await import("./laterdog/egress-command.ts")).egressCommand("/home/dog/.laterdog-engine/egress/0123456789abcdef.js", ["home.example.test"]);
  const call = (name: string, args: Record<string, unknown>, egress?: (boxId: string) => Promise<unknown>, asked: string[] = []) => tools.cloudComputerRpc({ method: "tools/call", params: { name, arguments: args } }, {
    cfg, boxId: () => "bx_23456789", signal: new AbortController().signal,
    gate: async () => ({ held: false }), assertActive: () => {},
    egress: egress && (async (boxId: string) => { asked.push(boxId); return await egress(boxId) as never; }),
  });

  it("builds today's command, byte for byte, when there is no proxy", async () => {
    const { isolatedRemoteCommand } = await import("./boat.ts");
    expect(isolatedRemoteCommand("echo hi")).toBe(today);
    expect(isolatedRemoteCommand("echo hi", undefined)).toBe(today);
  });

  it("sends exec as before when the setting is off or the computer has no proxy", async () => {
    await call("exec", { command: "echo hi" });
    await call("exec", { command: "echo hi" }, async () => undefined);
    await call("exec", { command: "echo hi" }, async () => { throw new Error("computer asleep"); });
    expect(calls).toHaveLength(3);
    for (const { body } of calls) {
      expect(body.command.startsWith("exec env -i HOME=")).toBe(true);
      expect(body.command).not.toContain("laterdog_egress");
      expect(body.command).not.toContain("PROXY");
    }
  });

  it("starts the computer's proxy if needed and hands its address to exec only once it answers", async () => {
    const proxy = await proxyFor();
    const asked: string[] = [];
    await call("exec", { command: "curl https://shop.example.test/" }, async () => proxy, asked);
    expect(asked).toEqual(["bx_23456789"]);
    const command = calls[0].body.command as string;
    expect(command.startsWith(`${proxy.ready}\nexec env -i HOME=`)).toBe(true);
    const words = command.slice(command.indexOf("DBUS_SESSION_BUS_ADDRESS"), command.indexOf("/bin/bash -c"));
    expect(words).toContain("${laterdog_egress:+HTTPS_PROXY=http://127.0.0.1:18080}");
    expect(words).toContain("${laterdog_egress:+NODE_USE_ENV_PROXY=1}");
    expect(words).toMatch(/\$\{laterdog_egress:\+NO_PROXY=[^}]*home\.example\.test\}/);
    expect(command).toContain("curl https://shop.example.test/");
  });

  it("sets up the Mac route for every tool call, and hands the proxy only to tools that run a web command", async () => {
    const proxy = await proxyFor();
    const asked: string[] = [];
    await call("screenshot", {}, async () => proxy, asked);
    await call("click", { x: 1, y: 1 }, async () => proxy, asked);
    await call("get_screen_size", {}, async () => proxy, asked);
    expect(asked).toEqual(["bx_23456789", "bx_23456789", "bx_23456789"]);
    expect(JSON.stringify(calls)).not.toContain("laterdog_egress");
    for (const name of ["exec", "open_url", "run_actions", "page_open", "page_click", "page_read"]) expect(tools.EGRESS_TOOLS.has(name)).toBe(true);
    for (const name of ["screenshot", "click", "type", "key", "scroll", "get_screen_size", "fill_secure_field"]) expect(tools.EGRESS_TOOLS.has(name)).toBe(false);
  });

  it("sets up the Mac route before a sign-in is typed into the page", async () => {
    const asked: Array<[string, boolean]> = [];
    const order: string[] = [];
    const answered = await tools.cloudComputerRpc({ method: "tools/call", params: { name: "fill_secure_field", arguments: { form_id: "0d2f3c9e-5b1a-4c7d-8e6f-1a2b3c4d5e6f", field_id: "password", x: 10, y: 10 } } }, {
      cfg, boxId: () => "bx_23456789", signal: new AbortController().signal, gate: async () => ({ held: false }), assertActive: () => {},
      secureForms: { field: () => { order.push("typed"); return { ok: false, text: "That form is no longer open." }; } } as never,
      egress: async (boxId: string, onBoxScreen: boolean) => { asked.push([boxId, onBoxScreen]); order.push("route"); return undefined; },
    }) as { isError?: boolean };
    expect(asked).toEqual([["bx_23456789", false]]);
    expect(order).toEqual(["route", "typed"]);
    expect(answered.isError).toBe(true);
  });

  it("sets up the Mac route for the box screen's browser, and still points only the box's commands at the proxy", async () => {
    expect(tools.exportsEgressProxy("exec", true)).toBe(true);
    expect(tools.exportsEgressProxy("exec", false)).toBe(true);
    expect(tools.exportsEgressProxy("page_open", false)).toBe(true);
    expect(tools.exportsEgressProxy("open_url", false)).toBe(true);
    for (const name of ["page_open", "page_read", "open_url", "run_actions"]) expect(tools.exportsEgressProxy(name, true)).toBe(false);
    expect(tools.exportsEgressProxy("screenshot", false)).toBe(false);
    const proxy = await proxyFor();
    const asked: Array<[string, boolean]> = [];
    const ran: string[] = [];
    const screen = async (command: string) => { ran.push(command); return { ok: true, exitCode: 0, stdout: "", stderr: "" }; };
    const onBox = (name: string, args: Record<string, unknown>) => tools.cloudComputerRpc({ method: "tools/call", params: { name, arguments: args } }, {
      cfg, boxId: () => undefined, signal: new AbortController().signal, gate: async () => ({ held: false }), assertActive: () => {},
      screen, screenCommands: true, egress: async (boxId: string, onBoxScreen: boolean) => { asked.push([boxId, onBoxScreen]); return proxy; },
    });
    await onBox("open_url", { url: "https://shop.example.test/" });
    expect(asked).toEqual([["personal-box", true]]);
    expect(ran.every(command => !command.includes("laterdog_egress"))).toBe(true);
    await onBox("exec", { command: "curl https://shop.example.test/" });
    expect(asked).toEqual([["personal-box", true], ["personal-box", true]]);
    expect(ran.at(-1)).toContain(`${proxy.ready}\n${proxy.exports}\ncurl https://shop.example.test/\n`);
    expect(calls).toHaveLength(0);
  });

  it("exports the proxy for a command on the personal box, and leaves it untouched without one", async () => {
    const proxy = await proxyFor();
    const ran: string[] = [];
    const box = async (command: string) => { ran.push(command); return { ok: true, exitCode: 0, stdout: "", stderr: "" }; };
    await tools.runCloudComputerTool(cfg, "fixture", "exec", { command: "echo hi" }, new AbortController().signal, undefined, undefined, box);
    await tools.runCloudComputerTool(cfg, "fixture", "exec", { command: "echo hi" }, new AbortController().signal, undefined, undefined, box, undefined, undefined, undefined, proxy);
    expect(ran[0]).toBe("echo hi");
    expect(ran[1]).toBe(`${proxy.ready}\n${proxy.exports}\necho hi`);
    expect(proxy.exports).toContain("export HTTPS_PROXY='http://127.0.0.1:18080'");
    expect(calls).toHaveLength(0);
  });
});

describe("cloud computer tools", () => {
  it("lists the same tools for every engine, the page tools included until their switch is set to false", async () => {
    const screenTools = [
      "screenshot", "get_screen_size", "zoom", "click", "move", "drag", "type_text", "key_press", "scroll", "run_actions", "open_url", "exec",
      "request_secure_form", "fill_secure_field", "secure_form_result",
    ];
    const listed = await rpc({ method: "tools/list", params: {} }).done as { tools: Array<{ name: string }> };
    expect(listed.tools.map(tool => tool.name)).toEqual([...screenTools, "page_open", "page_read", "page_click", "page_fill", "page_select", "page_press", "page_back", "page_text"]);
    expect(tools.computerToolsFor({ ...cfg, features: { pageTools: false } }).map(tool => tool.name)).toEqual(screenTools);
    expect(calls).toEqual([]);
  });

  it("sends a click on another service's computer as it was, with no switch saved", async () => {
    await tools.cloudComputerRpc({ method: "tools/call", params: { name: "click", arguments: { x: 10, y: 20 } } }, {
      cfg, boxId: () => "bx_23456789", signal: new AbortController().signal, gate: async () => ({ held: false }), assertActive: () => {},
      chat: { threadId: "thread-1", botId: "dog-1" },
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body.command).toContain("xdotool click");
    expect(calls[0]!.body.command).not.toContain("laterdog-screen");
    expect(calls[0]!.body.command).not.toContain("python3");
  });

  it("takes a command long enough to write a whole file, and names the rule and the size of one past the limit", () => {
    const page = `cat > page.html <<'EOF'\n${"<p>row</p>\n".repeat(4_000)}EOF`;
    expect(tools.cloudComputerCallProblem("exec", { command: page })).toBeNull();
    expect(tools.cloudComputerCallProblem("exec", { command: "x".repeat(50_001) }))
      .toBe("Tool arguments do not match the advertised input schema: command: must NOT have more than 50000 characters (it has 50001).");
    expect(tools.cloudComputerCallProblem("click", { x: "1", y: 2 }))
      .toBe("Tool arguments do not match the advertised input schema: x: must be integer.");
    expect(tools.cloudComputerCallProblem("click", "x=1")).toBe("Tool arguments must be a JSON object that matches the advertised input schema.");
  });

  const watching = (doomed: string[] = []) => {
    const seen: Array<{ listing: TabListing; opened: Opened | null | undefined }> = [];
    const closed: Array<Target[] | null> = [];
    const watch: TabWatch = {
      choose: () => ({ target: "MINE0001", avoid: ["PERSON01"] }),
      seen: (listing, opened) => { seen.push({ listing, opened }); return doomed; },
      closed: (after) => { closed.push(after); },
    };
    return { watch, seen, closed };
  };

  it("lists the browser's tabs before and after a click and hands them over without showing them to the dog", async () => {
    const before = JSON.stringify([{ id: "AAAA1111", type: "page", url: "https://example.com/" }]);
    const tabs = JSON.stringify([{ id: "AAAA1111", type: "page", url: "https://example.com/" }, { id: "BBBB2222", type: "browser_ui", url: "chrome://x" }]);
    commandReply = { exitCode: 0, stdout: `${before}\n<<laterdog-tabs-before>>\nclicked\n<<laterdog-tabs>>\n${tabs}`, stderr: "" };
    const { watch, seen } = watching();
    const boxes: string[] = [];
    const result = await tools.cloudComputerRpc({ method: "tools/call", params: { name: "click", arguments: { x: 1, y: 2 } } }, {
      cfg, boxId: () => "bx_23456789", signal: new AbortController().signal,
      gate: async () => ({ held: false }), assertActive: () => {},
      tabs: (boxId, tool) => { boxes.push(`${boxId} ${tool}`); return watch; },
    }) as { content: Array<{ text: string }> };
    expect(calls[0].body.command).toContain("/json/list");
    expect(JSON.parse(result.content[0].text).stdout).toBe("clicked");
    expect(boxes).toEqual(["bx_23456789 click"]);
    expect(seen).toEqual([{ listing: { before: [{ id: "AAAA1111", url: "https://example.com/" }], after: [{ id: "AAAA1111", url: "https://example.com/" }] }, opened: null }]);
  });

  it("runs a relative shell edit in its assigned folder and checkpoints before answering", async () => {
    const operations: string[] = [];
    await tools.cloudComputerRpc({ method: "tools/call", params: { name: "exec", arguments: { command: "printf ready > note.md" } } }, {
      cfg, boxId: () => "bx_23456789", signal: new AbortController().signal,
      gate: async () => ({ held: false }), assertActive: () => {},
      workingFolder: async boxId => {
        operations.push(boxId);
        return { cwd: "/data/selected project", save: async () => { operations.push("saved"); } };
      },
    });
    expect(calls[0].body.command).toContain("/data/selected project");
    expect(calls[0].body.command).toContain("|| exit 1");
    expect(operations).toEqual(["bx_23456789", "saved"]);
  });

  it("answers a command that begins with a long sleep without loading the folder or running it", async () => {
    const operations: string[] = [];
    const result = await tools.cloudComputerRpc({ method: "tools/call", params: { name: "exec", arguments: { command: "sleep 58; tail -5 /tmp/build.log" } } }, {
      cfg, boxId: () => "bx_23456789", signal: new AbortController().signal,
      gate: async () => ({ held: false }), assertActive: () => {},
      workingFolder: async () => { operations.push("loaded"); return { cwd: "/data/project", save: async () => { operations.push("saved"); } }; },
    }) as { isError?: boolean; content: Array<{ text: string }> };
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("run_on_computer");
    expect(calls).toEqual([]);
    expect(operations).toEqual([]);
  });

  it("leaves a dog's own commands and screenshots unwrapped", async () => {
    const { watch, seen } = watching();
    await tools.cloudComputerRpc({ method: "tools/call", params: { name: "exec", arguments: { command: "echo hi" } } }, {
      cfg, boxId: () => "bx_23456789", signal: new AbortController().signal,
      gate: async () => ({ held: false }), assertActive: () => {},
      tabs: () => watch,
    });
    expect(calls[0].body.command).not.toContain("/json/list");
    expect(seen).toEqual([]);
  });

  it("opens a page in the dog's own tab, and in a new one only when asked, then records which tab it used", async () => {
    const commands: string[] = [];
    const agent = (answer: Record<string, unknown>) => async (command: string) => {
      commands.push(command);
      return { ok: true, exitCode: 0, stdout: `[]\n<<laterdog-tabs-before>>\n${JSON.stringify(answer)}\n<<laterdog-tabs>>\n[{"id":"MINE0001","type":"page","url":"https://shop.test/"}]`, stderr: "" };
    };
    const payload = (command: string) => JSON.parse(Buffer.from(/'([A-Za-z0-9+/=]+)'; elif /.exec(command)![1]!, "base64").toString("utf8"));
    const own = watching();
    const reused = await tools.runCloudComputerTool(cfg, "fixture", "open_url", { url: "https://shop.test/" }, new AbortController().signal, own.watch, undefined,
      agent({ ok: true, text: "Page: Shop (https://shop.test/)", tab: "MINE0001", opened: false }));
    expect(reused).toEqual({ content: [{ type: "text", text: "Page: Shop (https://shop.test/). Opened in your tab; take a screenshot to see it before acting." }] });
    expect(payload(commands[0]!)).toMatchObject({ action: "go", url: "https://shop.test/", target: "MINE0001", avoid: ["PERSON01"] });
    expect(payload(commands[0]!).fresh).toBeUndefined();
    expect(commands[0]).toContain("else nohup xdg-open 'https://shop.test/'");
    expect(own.seen[0]!.opened).toEqual({ id: "MINE0001", keep: false });
    const beside = watching();
    const fresh = await tools.runCloudComputerTool(cfg, "fixture", "open_url", { url: "https://cart.test/", new_tab: true, keep_open: true }, new AbortController().signal, beside.watch, undefined,
      agent({ ok: true, text: "Page: Cart (https://cart.test/)", tab: "NEWTAB01", opened: true }));
    expect((fresh.content[0] as { text: string }).text).toContain("Opened in a new tab");
    expect(payload(commands[1]!)).toMatchObject({ action: "go", fresh: true });
    expect(beside.seen[0]!.opened).toEqual({ id: "NEWTAB01", keep: true });
    const refused = await tools.runCloudComputerTool(cfg, "fixture", "open_url", { url: "https://down.test/" }, new AbortController().signal, watching().watch, undefined,
      agent({ ok: false, error: "The page did not open: net::ERR_NAME_NOT_RESOLVED", tab: "MINE0001" }));
    expect(refused).toEqual({ isError: true, content: [{ type: "text", text: "The page did not open: net::ERR_NAME_NOT_RESOLVED" }] });
  });

  it("closes the tabs past the cap right after the call that opened one too many", async () => {
    const commands: string[] = [];
    const exec = async (command: string) => {
      commands.push(command);
      return { ok: true, exitCode: 0, stdout: command.includes("/json/close/") ? '[{"id":"KEEP0001","type":"page","url":"https://k.test/"}]' : '[]\n<<laterdog-tabs-before>>\n\n<<laterdog-tabs>>\n[{"id":"KEEP0001","type":"page","url":"https://k.test/"}]', stderr: "" };
    };
    const { watch, closed } = watching(["OLDTAB01", "OLDTAB02"]);
    await tools.runCloudComputerTool(cfg, "fixture", "click", { x: 1, y: 1 }, new AbortController().signal, watch, undefined, exec);
    expect(commands).toHaveLength(2);
    expect(commands[1]).toContain("/json/close/OLDTAB01");
    expect(commands[1]).toContain("/json/close/OLDTAB02");
    expect(closed).toEqual([[{ id: "KEEP0001", url: "https://k.test/" }]]);
  });

  it.each([
    ["click", { x: 3, y: 4, button: "right", count: 2 }, "click --repeat 2 --delay 100 3"],
    ["move", { x: 7, y: 8 }, "TX=$(( 7 * 100 / P )); TY=$(( 8 * 100 / P ))"],
    ["drag", { x: 1, y: 2, to_x: 3, to_y: 4 }, "TX=$(( 3 * 100 / P )); TY=$(( 4 * 100 / P ))"],
    ["scroll", { x: 4, y: 3, direction: "down", amount: 2 }, "click --repeat 2 --delay 80 5"],
    ["key_press", { key: "ctrl+l" }, "key --clearmodifiers"],
    ["type_text", { text: "Unicode: 日本語 ' $(echo unsafe)" }, "base64 -d | xclip"],
    ["open_url", { url: "https://example.com/?a='&b=2" }, "xdg-open"],
    ["exec", { command: "printf hello" }, "printf hello"],
    ["get_screen_size", {}, "getdisplaygeometry"],
  ] as const)("runs %s on the assigned Boat only, with the server's own account", async (name, args, expected) => {
    const call = rpc({ method: "tools/call", params: { name, arguments: args } });
    const result = await call.done as { isError?: boolean; content: Array<{ text?: string }> };
    expect(result.isError).not.toBe(true);
    if (name === "open_url") expect(result.content[0].text).toContain("Page loading is not confirmed");
    expect(call.gated()).toBe(1);
    expect(call.checks()).toBe(2);
    expect(calls.map(entry => entry.path)).toEqual(["/boxes/bx_23456789/commands"]);
    expect(calls[0].authorization).toBe("Bearer synthetic-box-key");
    expect(calls[0].body.command).toContain("exec env -i");
    expect(calls[0].body.command).toContain(expected);
    expect(calls[0].body.command).not.toContain("synthetic-box-key");
    if (name === "type_text") expect(calls[0].body.command).not.toContain("$(echo unsafe)");
  });

  const ownComputer = (stdout: string, seen: string[] = []) => async (command: string) => {
    seen.push(command);
    return { ok: true, exitCode: 0, stdout, stderr: "" };
  };

  it("returns screenshots capped at 1024 pixels wide and compressed, taken in one command, as MCP images", async () => {
    const seen: string[] = [];
    const result = await tools.runCloudComputerTool(cfg, "fixture", "screenshot", {}, new AbortController().signal, undefined, undefined, ownComputer(`${jpeg}\n`, seen));
    expect(result).toEqual({ content: [{ type: "image", mimeType: "image/jpeg", data: jpeg }, { type: "text", text: "The picture is 1x1 pixels." }] });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain("--quality 60 --thumb");
    expect(seen[0]).toContain("102400");
  });

  it("says the screenshot failed rather than sending something that is not a picture", async () => {
    const result = await tools.runCloudComputerTool(cfg, "fixture", "screenshot", {}, new AbortController().signal, undefined, undefined, ownComputer("captured"));
    expect(result.isError).toBe(true);
    expect(result.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("The screenshot failed") });
  });

  it("keeps today's full-size screenshot and real coordinates on a computer from the older provider", async () => {
    const shot = await rpc({ method: "tools/call", params: { name: "screenshot", arguments: {} } }).done;
    expect(shot).toEqual({ content: [{ type: "image", mimeType: "image/jpeg", data: Buffer.from(jpeg, "base64").toString("base64") }, { type: "text", text: "The picture is 1x1 pixels." }] });
    expect(calls[0].body.command).toContain("laterdog-panel.jpg.model.jpg");
    expect(calls[1].path).toContain("laterdog-panel.jpg.model.jpg");
    calls.length = 0;
    await rpc({ method: "tools/call", params: { name: "click", arguments: { x: 1023, y: 639 } } }).done;
    expect(calls[0].body.command).toContain("1023 * 100 / P");
    expect(calls[0].body.command).not.toContain("102400");
    calls.length = 0;
    await rpc({ method: "tools/call", params: { name: "get_screen_size", arguments: {} } }).done;
    expect(calls[0].body.command).not.toContain("102400");
    calls.length = 0;
    const desk = { open: () => ({ error: "unused" }), field: () => ({ ok: true, host: "login.example.test", label: "Password", value: "S3cret-pass!" }), typed: () => ({ last: true }) } as unknown as SecureFormDesk;
    await rpc({ method: "tools/call", params: { name: "fill_secure_field", arguments: { form_id: "f1", field_id: "password", x: 1023, y: 639 } } }, { held: false }, new AbortController().signal, desk).done;
    expect(calls[0].body.command).toContain("SX=$(( 1023 * 100 / P ))");
    expect(calls[0].body.command).not.toContain("102400");
  });

  it("stops a run as soon as the person takes control, before the next step and before the reading", async () => {
    let gates = 0;
    const result = await tools.cloudComputerRpc({ method: "tools/call", params: { name: "run_actions", arguments: { steps: [
      { action: "type", text: "first" }, { action: "type", text: "second" }, { action: "key", key: "Return" }, { action: "click", x: 5, y: 5 },
    ] } } }, {
      cfg, boxId: () => "bx_23456789", signal: new AbortController().signal,
      gate: async () => (++gates <= 2 ? { held: false } : { held: true, blockedReason: "Jacob is using the cloud computer." }),
      assertActive: () => {},
    }) as { isError?: boolean; content: Array<{ type: string; text?: string }> };
    expect(calls.filter((entry) => entry.path.endsWith("/commands"))).toHaveLength(1);
    expect(result.isError).toBe(true);
    expect(result.content).toHaveLength(1);
    expect(result.content[0]!.text).toContain("A person has taken control of the cloud computer");
    expect(result.content[0]!.text).toContain("before step 2 of 4");
    expect(result.content[0]!.text).toContain("Done before it: type 5 characters.");
  });

  it("takes no reading when the person took control while a step was failing, and still says which step failed", async () => {
    let gates = 0;
    commandReply = { exitCode: 1, stdout: "", stderr: "xdotool: no window" };
    const result = await tools.cloudComputerRpc({ method: "tools/call", params: { name: "run_actions", arguments: { steps: [
      { action: "type", text: "first" }, { action: "type", text: "second" },
    ] } } }, {
      cfg, boxId: () => "bx_23456789", signal: new AbortController().signal,
      gate: async () => (++gates <= 2 ? { held: false } : { held: true, blockedReason: "Jacob is using the cloud computer." }),
      assertActive: () => {},
    }) as { isError?: boolean; content: Array<{ type: string; text?: string }> };
    expect(calls.map((entry) => entry.path.split("/").at(-1)?.split("?")[0])).toEqual(["commands"]);
    expect(result.isError).toBe(true);
    expect(result.content).toHaveLength(1);
    expect(result.content[0]!.text).toContain("Step 1 of 2 (type 5 characters) failed");
    expect(result.content[0]!.text).toContain("A person has taken control of the cloud computer");
  });

  it.each([
    ["a shell fragment in a coordinate", "click", { x: "1; touch marker", y: 4 }],
    ["a file URL", "open_url", { url: "file:///etc/passwd" }],
    ["an extra field", "move", { x: 1, y: 2, after: "rm -rf /" }],
    ["a key with shell syntax", "key_press", { key: "a; reboot" }],
    ["an unknown tool", "computer_exec", { command: "true" }],
    ["non-object arguments", "exec", "true"],
  ])("refuses %s before the control gate or the Boat", async (_label, name, args) => {
    const call = rpc({ method: "tools/call", params: { name, arguments: args } });
    const result = await call.done as { isError?: boolean; content: Array<{ text: string }> };
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/input schema|Unknown cloud computer tool/);
    expect(call.gated()).toBe(0);
    expect(calls).toHaveLength(0);
    await expect(tools.runCloudComputerTool(cfg, "bx_23456789", name, args as never, new AbortController().signal))
      .resolves.toMatchObject({ isError: true });
    expect(calls).toHaveLength(0);
  });

  it.each([
    ["a person holds control", { held: true }, "NOT performed"],
    ["another thread owns the seat", { held: true, blockedReason: "Another thread is using this computer." }, "Another thread is using this computer."],
  ])("performs nothing on the Boat when %s", async (_label, gate, text) => {
    const call = rpc({ method: "tools/call", params: { name: "click", arguments: { x: 3, y: 4 } } }, gate);
    const result = await call.done as { isError?: boolean; content: Array<{ text: string }> };
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain(text);
    expect(calls).toHaveLength(0);
  });

  it("acts on the Boat the gate started, read only once the gate let the call through", async () => {
    let started: string | undefined;
    const result = await tools.cloudComputerRpc({ method: "tools/call", params: { name: "get_screen_size", arguments: {} } }, {
      cfg, boxId: () => started, signal: new AbortController().signal,
      gate: async () => { started = "bx_3456789a"; return { held: false }; }, assertActive: () => {},
    }) as { isError?: boolean };
    expect(result.isError).not.toBe(true);
    expect(calls.map(entry => entry.path)).toEqual(["/boxes/bx_3456789a/commands"]);
  });

  it("performs nothing when the gate let a call through and no Boat landed", async () => {
    const result = await tools.cloudComputerRpc({ method: "tools/call", params: { name: "exec", arguments: { command: "true" } } }, {
      cfg, boxId: () => null, signal: new AbortController().signal, gate: async () => ({ held: false }), assertActive: () => {},
    }) as { isError?: boolean; content: Array<{ text: string }> };
    expect(result).toEqual({ isError: true, content: [{ type: "text", text: tools.CLOUD_COMPUTER_NOT_READY }] });
    expect(calls).toHaveLength(0);
  });

  it("stops when the turn's capability is gone, before and after the Boat acts", async () => {
    const expired = () => { throw Object.assign(new Error("the internal turn capability has expired"), { status: 401 }); };
    await expect(tools.cloudComputerRpc({ method: "tools/list" }, {
      cfg, boxId: () => "bx_23456789", signal: new AbortController().signal, gate: async () => ({ held: false }), assertActive: expired,
    })).rejects.toThrow("expired");
    await expect(tools.cloudComputerRpc({ method: "tools/call", params: { name: "exec", arguments: { command: "true" } } }, {
      cfg, boxId: () => "bx_23456789", signal: new AbortController().signal, gate: async () => ({ held: false }), assertActive: expired,
    })).rejects.toThrow("expired");
    expect(calls).toHaveLength(0);
    await expect(rpc({ method: "resources/read" }).done).rejects.toMatchObject({ status: 400 });
  });

  describe("Secure Forms", () => {
    const SECURE_FORMS_UNAVAILABLE = "Secure Forms are not available in this conversation. Ask the person with request_takeover (one of your agents tools, not a computer tool) instead.";
    const request = (site: string) => ({
      method: "tools/call",
      params: { name: "request_secure_form", arguments: { title: "Sign in to Example", site, fields: [{ id: "password", label: "Password", type: "password" }] } },
    });
    const fill = { method: "tools/call", params: { name: "fill_secure_field", arguments: { form_id: "form-1", field_id: "password", x: 640, y: 400, submit: true } } };
    const desk = (value = "correct horse 'battery' $(staple)") => ({
      open: vi.fn<SecureFormDesk["open"]>(() => ({ formId: "form-1" })),
      field: vi.fn<SecureFormDesk["field"]>(() => ({ ok: true, host: "example.com", label: "Password", value })),
      typed: vi.fn<SecureFormDesk["typed"]>(() => ({ last: true })),
      result: vi.fn<SecureFormDesk["result"]>(() => ({ ok: true, text: "Noted: signed in on example.com. Carry on with the task." })),
    });
    const report = (args: Record<string, unknown>) => ({ method: "tools/call", params: { name: "secure_form_result", arguments: args } });

    it("opens no sign-in form when the site is an app to connect first, until the dog says what it tried", async () => {
      const forms = desk();
      const looked: unknown[] = [];
      const lookFirst = async (asked: { label: string; site: string }) => { looked.push(asked); return "No card was shown, because there is something to try first."; };
      const first = rpc(request("app.example.com"), { held: false }, undefined, forms, lookFirst);
      expect(await first.done).toEqual({ content: [{ type: "text", text: "No card was shown, because there is something to try first." }] });
      expect(looked).toEqual([{ label: "Sign in to Example", site: "app.example.com" }]);
      expect(forms.open).not.toHaveBeenCalled();
      const again = { method: "tools/call", params: { name: "request_secure_form", arguments: { ...request("app.example.com").params.arguments, tried: "its tools cannot set up invoices" } } };
      await rpc(again, { held: false }, undefined, forms, lookFirst).done;
      expect(looked).toHaveLength(1);
      expect(forms.open).toHaveBeenCalledTimes(1);
    });

    it("opens a form for a one-time code or contact details without looking for an app", async () => {
      const forms = desk();
      let looks = 0;
      const code = { method: "tools/call", params: { name: "request_secure_form", arguments: { title: "Example sign-in code", site: "app.example.com", fields: [{ id: "code", label: "Code", type: "code" }] } } };
      await rpc(code, { held: false }, undefined, forms, async () => { looks += 1; return "something to try first"; }).done;
      expect(looks).toBe(0);
      expect(forms.open).toHaveBeenCalledTimes(1);
    });

    it("opens the sign-in form when looking finds no app", async () => {
      const forms = desk();
      await rpc(request("app.example.com"), { held: false }, undefined, forms, async () => null).done;
      expect(forms.open).toHaveBeenCalledTimes(1);
    });

    it("takes the dog's word on how the site answered, without the control gate or the computer", async () => {
      const forms = desk();
      const call = rpc(report({ form_id: "form-1", result: "rejected", site_said: "Incorrect password." }), { held: true }, undefined, forms);
      expect(await call.done).toEqual({ content: [{ type: "text", text: "Noted: signed in on example.com. Carry on with the task." }] });
      expect(forms.result).toHaveBeenCalledWith("form-1", "rejected", "Incorrect password.");
      expect(call.gated()).toBe(0);
      expect(calls).toEqual([]);
      forms.result.mockReturnValueOnce({ ok: false, text: "The person has not filled in this form yet." });
      expect(await rpc(report({ form_id: "form-1", result: "signed_in" }), { held: false }, undefined, forms).done)
        .toEqual({ isError: true, content: [{ type: "text", text: "The person has not filled in this form yet." }] });
      expect(await rpc(report({ form_id: "form-1", result: "maybe" }), { held: false }, undefined, forms).done).toMatchObject({ isError: true });
      expect(await rpc(report({ form_id: "form-1", result: "signed_in" })).done).toEqual({ isError: true, content: [{ type: "text", text: SECURE_FORMS_UNAVAILABLE }] });
    });

    it("opens a form without the control gate or the Boat", async () => {
      const forms = desk();
      const call = rpc(request("https://www.example.com/login"), { held: true }, undefined, forms);
      const result = await call.done as { isError?: boolean; content: Array<{ text: string }> };
      expect(result.isError).not.toBe(true);
      expect(result.content[0].text).toContain("form_id \"form-1\"");
      expect(forms.open).toHaveBeenCalledWith({ title: "Sign in to Example", host: "example.com", fields: [{ id: "password", label: "Password", type: "password" }] });
      expect(call.gated()).toBe(0);
      expect(call.checks()).toBe(1);
      expect(calls).toEqual([]);
    });

    it("refuses a form where the conversation cannot show one, or for a shared address", async () => {
      expect(await rpc(request("example.com")).done).toEqual({ isError: true, content: [{ type: "text", text: SECURE_FORMS_UNAVAILABLE }] });
      const forms = desk();
      expect(await rpc(request("github.io"), { held: false }, undefined, forms).done)
        .toMatchObject({ isError: true, content: [{ text: expect.stringContaining("shared by many sites") }] });
      expect(forms.open).not.toHaveBeenCalled();
      expect(calls).toEqual([]);
    });

    it("types a value through the gate as base64 and never reports it back", async () => {
      commandReply = { exitCode: 0, stdout: "FIELD=held\n", stderr: "" };
      const forms = desk();
      const call = rpc(fill, { held: false }, undefined, forms);
      const result = await call.done as { isError?: boolean; content: Array<{ text: string }> };
      expect(result.isError).not.toBe(true);
      expect(result.content[0].text).toContain("Typed Password into the page on example.com and pressed Enter.");
      expect(JSON.stringify(result)).not.toMatch(/captured|staple/);
      expect(call.gated()).toBe(1);
      expect(calls.map(entry => entry.path)).toEqual(["/boxes/bx_23456789/commands"]);
      expect(calls[0].body.command).toContain("exec env -i");
      expect(calls[0].body.command).toContain(Buffer.from("correct horse 'battery' $(staple)").toString("base64"));
      expect(calls[0].body.command).not.toContain("staple");
      expect(forms.typed).toHaveBeenCalledWith("form-1", "password", true);
    });

    it("types nothing while a person holds the computer or the conversation has no forms", async () => {
      const forms = desk();
      expect(await rpc(fill, { held: true }, undefined, forms).done).toMatchObject({ isError: true });
      expect(forms.field).not.toHaveBeenCalled();
      expect(await rpc(fill).done).toEqual({ isError: true, content: [{ type: "text", text: SECURE_FORMS_UNAVAILABLE }] });
      expect(calls).toEqual([]);
    });

    it("lets a dog name a field by its label, and counts the try under the field's own id", async () => {
      commandReply = { exitCode: 0, stdout: "FIELD=held\n", stderr: "" };
      const forms = desk();
      forms.field.mockReturnValue({ ok: true, id: "password", host: "example.com", label: "Account password", value: "S3cret-pass!" });
      const byLabel = { method: "tools/call", params: { name: "fill_secure_field", arguments: { ...fill.params.arguments, field_id: "Account password" } } };
      const result = await rpc(byLabel, { held: false }, undefined, forms).done as { isError?: boolean };
      expect(result.isError).not.toBe(true);
      expect(forms.field).toHaveBeenCalledWith("form-1", "Account password");
      expect(forms.typed).toHaveBeenCalledWith("form-1", "password", true);
    });

    it("tells the dog why a value was not typed, without counting it", async () => {
      commandReply = { exitCode: 7, stdout: "HOST=evil.test\n", stderr: "" };
      const forms = desk();
      const result = await rpc(fill, { held: false }, undefined, forms).done as { isError?: boolean; content: Array<{ text: string }> };
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain("The browser is on evil.test, not example.com, so nothing was typed.");
      expect(forms.typed).not.toHaveBeenCalled();
    });
  });

  it("aborts an in-flight Boat command without retrying it", async () => {
    holdCommand = true;
    const started = new Promise<void>(resolve => { commandStarted = resolve; });
    const abort = new AbortController();
    const running = rpc({ method: "tools/call", params: { name: "exec", arguments: { command: "printf fixture" } } }, { held: false }, abort.signal).done;
    const rejected = expect(running).rejects.toThrow();
    await started;
    abort.abort();
    await rejected;
    expect(calls.filter(entry => entry.path.endsWith("/commands"))).toHaveLength(1);
    server.closeAllConnections();
  });

});

describe("vault items on the personal box", () => {
  const items = (saved: Record<string, string>, kept: Record<string, string> = {}) => ({
    owner: true, by: "dog-1",
    secret: (name: string) => saved[name] ?? null,
    names: () => Object.keys(saved),
    save: (name: string, value: string) => { kept[name] = value; return { replaced: false }; },
  });

  it("hands a vault item to a box command and masks it in the output", async () => {
    const ran: string[] = [];
    const box = async (command: string) => { ran.push(command); return { ok: true, exitCode: 0, stdout: "token=s3cret-value\n", stderr: "" }; };
    const result = await tools.runCloudComputerTool(cfg, "fixture", "exec", { command: "printf 'token=%s\\n' \"$GH\"", vault: [{ name: "gh", as: "env", env: "GH" }] }, new AbortController().signal, undefined, items({ gh: "s3cret-value" }), box);
    expect(result.isError).toBeFalsy();
    expect(ran).toHaveLength(1);
    expect(ran[0]).toContain("export GH=");
    expect(ran[0]).not.toContain("s3cret-value");
    expect(JSON.stringify(result)).not.toContain("s3cret-value");
    expect(calls).toHaveLength(0);
  });

  it("keeps a value a box command printed with vault_capture", async () => {
    const kept: Record<string, string> = {};
    const box = async () => ({ ok: true, exitCode: 0, stdout: "fresh-key-123\n", stderr: "" });
    const result = await tools.runCloudComputerTool(cfg, "fixture", "exec", { command: "make-key", vault_capture: "deploy-key" }, new AbortController().signal, undefined, items({}, kept), box);
    expect(result.isError).toBeFalsy();
    expect(kept).toEqual({ "deploy-key": "fresh-key-123" });
    expect(JSON.stringify(result)).not.toContain("fresh-key-123");
  });
});
