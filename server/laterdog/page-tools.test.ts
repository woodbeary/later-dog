import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { isolatedRemoteCommand } from "../boat.ts";
import { CLOUD_COMPUTER_TOOLS, computerToolsFor, runCloudComputerTool } from "../cloud-computer-tools.ts";
import type { AppConfig } from "../config.ts";
import { computerPrompt } from "../system-prompt.ts";
import { withTabListing } from "./cloud-tabs.ts";
import { openUrlCommand, PAGE_TOOLS, pageAgentCommand, pageAgentInput, pageOpenLaunch, pageToolsEnabled, runPageAgent, runPageTool, type RemoteExec } from "./page-tools.ts";

const off = { features: { pageTools: false } } as AppConfig;
const on = { features: { pageTools: true } } as AppConfig;
const signal = new AbortController().signal;
const answering = (stdout: string, seen: string[] = []): RemoteExec => async (command) => {
  seen.push(command);
  return { ok: true, exitCode: 0, stdout, stderr: "" };
};

const written = (file: string) => `for turn in {1..200}; do [ -s '${file}' ] && break; /bin/sleep 0.05; done`;

describe("page tools on the cloud computer's own browser", () => {
  it("are not offered and refuse a call while their switch is set to false", async () => {
    expect(computerToolsFor(off)).toBe(CLOUD_COMPUTER_TOOLS);
    const seen: string[] = [];
    const result = await runCloudComputerTool(off, "box", "page_read", {}, signal, undefined, undefined, answering("{}", seen));
    expect(result.isError).toBe(true);
    expect(seen).toEqual([]);
  });

  it.each<[string, AppConfig]>([["nothing is saved", {} as AppConfig], ["no page switch is saved", { features: {} } as AppConfig]])("are offered and answer a call when %s", async (_case, cfg) => {
    expect(pageToolsEnabled(cfg)).toBe(true);
    expect(computerToolsFor(cfg)).toEqual(computerToolsFor(on));
    const read = await runCloudComputerTool(cfg, "box", "page_read", {}, signal, undefined, undefined, answering(JSON.stringify({ ok: true, text: "Page: Shop" })));
    expect(read).toEqual({ content: [{ type: "text", text: "Page: Shop" }] });
    expect(computerPrompt("box", { pageTools: pageToolsEnabled(cfg) })).toContain("read its structure with page_open and page_read");
  });

  it.each([true, false])("leave the old in-app browser switch, saved as %s by earlier versions, out of it", (browser) => {
    expect(pageToolsEnabled({ features: { browser } } as AppConfig)).toBe(true);
    expect(pageToolsEnabled({ features: { browser, pageTools: false } } as AppConfig)).toBe(false);
  });

  it("are offered next to the screen tools when the switch is on, and stay small", () => {
    expect(computerToolsFor(on).map((entry) => entry.name)).toEqual([...CLOUD_COMPUTER_TOOLS, ...PAGE_TOOLS].map((entry) => entry.name));
    expect(PAGE_TOOLS.map((entry) => entry.name)).toEqual(["page_open", "page_read", "page_click", "page_fill", "page_select", "page_press", "page_back", "page_text"]);
    expect(Buffer.byteLength(JSON.stringify(PAGE_TOOLS))).toBeLessThan(2_600);
  });

  it("send one self-contained command to the computer and pass its answer back", async () => {
    const seen: string[] = [];
    const read = await runCloudComputerTool(on, "box", "page_read", { selector: "main" }, signal, undefined, undefined, answering(JSON.stringify({ ok: true, text: "Page: Shop" }), seen));
    expect(read).toEqual({ content: [{ type: "text", text: "Page: Shop" }] });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBe(pageAgentCommand(pageAgentInput("page_read", { selector: "main" })));
    const missing = await runPageTool(answering(JSON.stringify({ ok: false, error: "No element e9 on this page; read the page again." })), "page_click", { ref: "e9" }, signal);
    expect(missing).toEqual({ isError: true, content: [{ type: "text", text: "No element e9 on this page; read the page again." }] });
    const silent = await runPageTool(async () => ({ ok: false, exitCode: 127, stdout: "", stderr: "node: not found" }), "page_read", {}, signal);
    expect(silent.isError).toBe(true);
    expect(silent.content[0]!.text).toContain("node: not found");
  });

  it("keep the command for open_url small and every page command within what a computer and a personal box accept", () => {
    expect(openUrlCommand("https://shop.test/a?b=1").length).toBeLessThan(12_000);
    const choice = { target: "A".repeat(32), avoid: Array.from({ length: 40 }, () => "B".repeat(32)) };
    const longest: Array<[string, Record<string, unknown>]> = [
      ["page_fill", { ref: "e999999", text: "é".repeat(4_000) }],
      ["page_fill", { ref: "e999999", text: "\u0001".repeat(4_000) }],
      ["page_fill", { ref: "e999999", text: "😀".repeat(4_000) }],
      ["page_open", { url: `https://shop.test/${"é".repeat(1_980)}`, new_tab: true }],
      ["page_read", { selector: "é".repeat(300) }],
    ];
    for (const [name, args] of longest) {
      const command = withTabListing(pageAgentCommand(pageAgentInput(name, args, choice)));
      expect([name, command.length < 64_000, command.length]).toEqual([name, true, expect.any(Number)]);
      expect(isolatedRemoteCommand(command).length).toBeLessThan(100_000);
    }
  });

  it("open a page in the dog's own tab, beside it only when asked, and say which tab they used", async () => {
    const choice = { target: "MINE0001", avoid: ["PERSON01"] };
    expect(pageAgentInput("page_open", { url: "https://shop.test/" }, choice)).toMatchObject({ action: "open", url: "https://shop.test/", target: "MINE0001", avoid: ["PERSON01"] });
    expect(pageAgentInput("page_open", { url: "https://shop.test/" }, choice).fresh).toBeUndefined();
    expect(pageAgentInput("page_open", { url: "https://shop.test/", new_tab: true }, choice)).toMatchObject({ fresh: true });
    expect(pageAgentInput("page_read", {}, choice)).not.toHaveProperty("target");
    const opened = await runPageAgent(answering(JSON.stringify({ ok: true, text: "Page: Shop", tab: "MINE0001", opened: false })), "page_open", { url: "https://shop.test/" }, signal, choice);
    expect(opened).toEqual({ result: { content: [{ type: "text", text: "Page: Shop" }] }, tab: "MINE0001" });
    const forged = await runPageAgent(answering(JSON.stringify({ ok: true, text: "Page: Shop", tab: "x; rm -rf /" })), "page_open", { url: "https://shop.test/" }, signal);
    expect(forged.tab).toBeUndefined();
  });

  it("start a closed browser by its own command where there is one, and by the desktop opener where there is not", () => {
    for (const [installed, expected] of [[true, "chromium about:blank"], [false, "xdg-open about:blank"]] as const) {
      const bin = mkdtempSync(join(tmpdir(), "page-launch-"));
      const ran = join(bin, "ran");
      const shim = (name: string, body: string) => {
        writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
        chmodSync(join(bin, name), 0o755);
      };
      shim("curl", "exit 7");
      shim("nohup", 'exec "$@"');
      shim("xdg-open", `echo "xdg-open $*" >> '${ran}'`);
      if (installed) shim("chromium", `echo "chromium $*" >> '${ran}'`);
      spawnSync("/bin/bash", ["-c", `${pageOpenLaunch()}; ${written(ran)}`], { env: { PATH: bin } });
      expect([installed, existsSync(ran) ? readFileSync(ran, "utf8").trim() : "nothing"]).toEqual([installed, expected]);
      rmSync(bin, { recursive: true, force: true });
    }
  });

  it("start a dog's closed browser on a shared computer with its own profile and debugging port", () => {
    const bin = mkdtempSync(join(tmpdir(), "page-launch-"));
    const ran = join(bin, "ran");
    for (const [name, body] of [["curl", "exit 7"], ["nohup", 'exec "$@"'], ["xdg-open", `echo "xdg-open $*" >> '${ran}'`], ["chromium", `echo "chromium $*" >> '${ran}'`]] as const) {
      writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
      chmodSync(join(bin, name), 0o755);
    }
    const env = { PATH: bin, HOME: join(bin, "scout", "home"), LATERDOG_PAGE_CDP_PORT: "9304" };
    const flags = `chromium --user-data-dir=${join(bin, "scout", "chromium")} --start-maximized --remote-debugging-port=9304 --remote-debugging-address=127.0.0.1`;
    for (const [command, page] of [[pageOpenLaunch(), "about:blank"], [openUrlCommand("https://shop.test/?a=1&b='2'"), "https://shop.test/?a=1&b='2'"]] as const) {
      rmSync(ran, { force: true });
      spawnSync("/bin/bash", ["-c", `${command}\n${written(ran)}`], { env });
      expect(existsSync(ran) ? readFileSync(ran, "utf8").trim() : "nothing").toBe(`${flags} ${page}`);
    }
    rmSync(bin, { recursive: true, force: true });
  });

  it("take a line to read a long page on from", () => {
    expect(pageAgentInput("page_read", { from: 40 })).toMatchObject({ action: "read", from: 40 });
    expect(pageAgentInput("page_read", {})).not.toHaveProperty("from");
  });

  it("refuse arguments outside their schema, such as a made-up ref", async () => {
    for (const [name, args] of [["page_click", { ref: "#login" }], ["page_open", { url: "file:///etc/passwd" }], ["page_fill", { ref: "e1", text: "x", vault: [] }]] as const) {
      const result = await runCloudComputerTool(on, "box", name, args, signal, undefined, undefined, answering("{}"));
      expect([name, result.isError]).toEqual([name, true]);
    }
  });

  it("tell a dog to read the page first only while the switch is on, and leave the instructions byte for byte otherwise", () => {
    const sha = (text: string) => createHash("sha256").update(text).digest("hex");
    expect(sha(computerPrompt("box"))).toBe("cc15c6ce550eae8424cf4d3ddbc44b8176e2f34743b90eba365df207b41fbf5d");
    expect(computerPrompt("box", { pageTools: false })).toBe(computerPrompt("box"));
    expect(computerPrompt("local", { pageTools: true })).toBe(computerPrompt("local"));
    const steered = computerPrompt("box", { pageTools: true });
    expect(steered).toContain("read its structure with page_open and page_read");
    expect(steered).toContain("take a screenshot only when the structure does not show what you need");
    expect(steered.startsWith(computerPrompt("box").slice(0, 120))).toBe(true);
  });
});
