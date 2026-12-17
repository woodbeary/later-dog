import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

import { resolveAgentBrowserBinary } from "../../server/browser-engine.ts";
import { removeTempDir, waitForExit } from "../../server/testing/cleanup.ts";
import { runControlLaterDog } from "../control-laterdog.ts";
import { UI_TOOLS_DIR } from "./control-laterdog-ui.ts";
import { fixtureApi } from "./preview-fixture.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const CLI = join(ROOT, "scripts", "control-laterdog.ts");
const forced = process.env.LATERDOG_UI_E2E === "1";
const binary = resolveAgentBrowserBinary({ dataDir: UI_TOOLS_DIR, env: process.env });
const enabled = forced || Boolean(binary);
if (!enabled) {
  console.log(`skipping control-laterdog ui e2e: no agent-browser binary resolves (looked in ${UI_TOOLS_DIR}, LATERDOG_AGENT_BROWSER_PATH and PATH); set LATERDOG_UI_E2E=1 to install the pinned release`);
}
const run = enabled ? it : it.skip;
const LAUNCH_TIMEOUT_MS = forced ? 600_000 : 180_000;

const TOOL_CALLS = JSON.stringify([
  { name: "Bash", input: { command: "pnpm control:laterdog doctor" }, ok: true },
  { name: "Bash", input: { command: "pnpm control:laterdog ui click --name Missing" }, ok: false },
  { name: "Bash", input: { command: "pnpm control:laterdog ui flag --set features.showToolCalls=true --dry-run" }, ok: true },
]);
const REPLY = "hello from fake claude";
const evidenceDir = process.env.LATERDOG_UI_EVIDENCE_DIR ? resolve(ROOT, process.env.LATERDOG_UI_EVIDENCE_DIR) : mkdtempSync(join(tmpdir(), "laterdog-ui-evidence-"));
const ownsEvidenceDir = !process.env.LATERDOG_UI_EVIDENCE_DIR;

interface Launched {
  child: ReturnType<typeof spawn>;
  info: { ui: string; url: string; previewUrl: string; botId: string; dataDir: string; logPath: string };
  stderr: () => string;
}

const launches: Launched[] = [];

function launch(args: string[]): Promise<Launched> {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, ["--experimental-strip-types", CLI, "ui", "launch", ...args], {
      cwd: ROOT, env: process.env, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32",
    });
    const killGroup = (signal: NodeJS.Signals) => {
      if (child.pid && process.platform !== "win32") {
        try { process.kill(-child.pid, signal); return; } catch {}
      }
      child.kill(signal);
    };
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      killGroup("SIGINT");
      setTimeout(() => killGroup("SIGKILL"), 10_000).unref();
      fail(new Error(`ui launch printed no handle within ${LAUNCH_TIMEOUT_MS}ms\nstderr:\n${stderr}`));
    }, LAUNCH_TIMEOUT_MS);
    child.stderr!.on("data", (chunk: Buffer) => { stderr += String(chunk); });
    child.stdout!.on("data", (chunk: Buffer) => {
      stdout += String(chunk);
      if (settled) return;
      const start = stdout.startsWith("{") ? 0 : stdout.indexOf("\n{") + 1;
      if (start <= 0 && !stdout.startsWith("{")) return;
      try {
        const info = JSON.parse(stdout.slice(start));
        settled = true;
        clearTimeout(timer);
        const launched = { child, info, stderr: () => stderr };
        launches.push(launched);
        done(launched);
      } catch {}
    });
    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fail(new Error(`ui launch exited ${code} before printing a handle\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    });
  });
}

const ui = (verb: string, handle: string, ...args: string[]) =>
  runControlLaterDog(["ui", verb, "--ui", handle, ...args]) as Promise<Record<string, any>>;

const refsNamed = (snapshot: Record<string, any>, name: string, role?: string) =>
  Object.entries(snapshot.refs as Record<string, { name: string; role: string }>)
    .filter(([, element]) => element.name === name && (!role || element.role === role))
    .map(([id]) => `@${id}`);

describe("control-laterdog ui drives the real renderer", () => {
  let launched: Launched | undefined;

  afterAll(async () => {
    for (const { child } of launches) {
      if (child.exitCode === null && child.signalCode === null) await waitForExit(child, { signal: "SIGINT", graceMs: 30_000 });
    }
    if (ownsEvidenceDir) await removeTempDir(evidenceDir);
  });

  run("shows the matched text inside a searched message", async () => {
    launched = await launch([]);
    const { info } = launched;
    await ui("type", info.ui, "--name", "Message Pepper", "--text", "Find the striped zebra");
    await ui("press", info.ui, "--keys", "Enter");
    await ui("wait-settle", info.ui, "--timeout", "60");
    expect(refsNamed(await ui("snapshot", info.ui, "--interactive"), "Find in conversation")).toEqual([]);
    await ui("click", info.ui, "--name", "More");
    await expect.poll(async () => (await ui("eval", info.ui, "--js", "[...document.querySelectorAll('[role=menuitem]')].find(item => item.textContent === 'Find in conversation⌘F') ? true : false")).result, { timeout: 10_000 }).toBe(true);
    await ui("eval", info.ui, "--js", "[...document.querySelectorAll('[role=menuitem]')].find(item => item.textContent === 'Find in conversation⌘F').click(); true");
    await ui("type", info.ui, "--name", "Find in this conversation", "--text", "zebra");
    const highlighted = async () => (await ui("eval", info.ui, "--js", "[...CSS.highlights.get('search-result-text') ?? []][0]?.toString() ?? null")).result;
    await expect.poll(async () => (await ui("snapshot", info.ui)).snapshot, { timeout: 10_000 }).toContain("1 of 1");
    expect((await ui("snapshot", info.ui)).snapshot).not.toContain("Show less");
    mkdirSync(evidenceDir, { recursive: true });
    await ui("screenshot", info.ui, "--out", join(evidenceDir, "search-result.png"));
    await expect.poll(async () => (await ui("eval", info.ui, "--js", "(() => { const row = [...document.querySelectorAll('[data-mid]')].find(el => el.textContent.includes('Find the striped zebra')); const bubble = row?.querySelector('[data-chat-bubble]'); return !!bubble && row.querySelector('.ring-2') === bubble && bubble.getBoundingClientRect().width < row.lastElementChild.getBoundingClientRect().width; })()")).result, { timeout: 10_000 }).toBe(true);
    await expect.poll(highlighted, { timeout: 10_000 }).toBe("zebra");
    await ui("type", info.ui, "--name", "Message Pepper", "--text", `${"hay ".repeat(160)}saffron`);
    await ui("press", info.ui, "--keys", "Enter");
    await ui("wait-settle", info.ui, "--timeout", "60");
    await ui("click", info.ui, "--name", "Find in this conversation");
    await ui("eval", info.ui, "--js", "document.querySelector('input[aria-label=\"Find in this conversation\"]').select(); true");
    await ui("press", info.ui, "--keys", "Backspace");
    await ui("type", info.ui, "--name", "Find in this conversation", "--text", "saffron");
    await expect.poll(highlighted, { timeout: 10_000 }).toBe("saffron");
    expect((await ui("eval", info.ui, "--js", "[...document.querySelectorAll('.chat-text')].find(el => el.textContent.includes('saffron'))?.classList.contains('max-h-[288px]')")).result).toBe(false);
    await expect.poll(async () => (await ui("eval", info.ui, "--js", "(() => { const range = [...CSS.highlights.get('search-result-text')][0]; const bounds = range.startContainer.parentElement.closest('.overflow-y-auto').getBoundingClientRect(); const match = range.getBoundingClientRect(); return match.top >= bounds.top && match.bottom <= bounds.bottom; })()")).result).toBe(true);
    await ui("click", info.ui, "--name", "Find in this conversation");
    await ui("eval", info.ui, "--js", "document.querySelector('input[aria-label=\"Find in this conversation\"]').select(); true");
    await ui("press", info.ui, "--keys", "Backspace");
    await ui("type", info.ui, "--name", "Find in this conversation", "--text", "fake claude");
    await expect.poll(highlighted, { timeout: 10_000 }).toBe("fake claude");
    await ui("press", info.ui, "--keys", "Escape");
    await ui("click", info.ui, "--name", "Search");
    await ui("type", info.ui, "--name", "Search dogs and messages", "--text", "zebra");
    await expect.poll(async () => (await ui("eval", info.ui, "--js", "[...document.querySelectorAll('mark')].some(mark => mark.textContent === 'zebra')")).result, { timeout: 10_000 }).toBe(true);
    await ui("eval", info.ui, "--js", "[...document.querySelectorAll('mark')].find(mark => mark.textContent === 'zebra').closest('button').click(); true");
    await expect.poll(highlighted, { timeout: 10_000 }).toBe("zebra");
    await waitForExit(launched.child, { signal: "SIGINT", graceMs: 30_000 });
    expect(launched.child.exitCode).toBe(0);
  }, LAUNCH_TIMEOUT_MS + 90_000);

  run("saves a key on Enter, checks it once saved, and keeps a refused or failed draft", async () => {
    launched = await launch([]);
    const { info } = launched;
    await fixtureApi(info.url)("PUT", "/api/config", {
      xai: { key: "fixture-saved-key", url: "http://127.0.0.1:1/v1" },
    });
    const evaluate = async (js: string) => (await ui("eval", info.ui, "--js", js)).result;
    const click = (name: string) => ui("click", info.ui, "--name", name);
    const input = `document.querySelector('input[aria-label="xAI API key"]')`;
    const testButton = `[...${input}.closest('[data-api-key-row]').querySelectorAll('button')].find(b => b.textContent === 'Test')`;
    const verdict = () => evaluate(`${input}.closest('[data-api-key-row]').querySelector('[role="status"]')?.textContent`);
    const rowText = () => evaluate(`${input}.closest('[data-api-key-row]').textContent`);
    const type = async (text: string) => {
      await click("xAI API key");
      await evaluate(`${input}.select(); true`);
      await ui("press", info.ui, "--keys", "Backspace");
      if (text) await ui("type", info.ui, "--name", "xAI API key", "--text", text);
    };
    const enter = () => ui("press", info.ui, "--keys", "Enter");
    await evaluate(`(() => {
      const original = window.fetch.bind(window);
      window.keyTests = [];
      window.keySaves = 0;
      window.rejectKeySave = false;
      window.fetch = (url, init = {}) => {
        if (String(url) === '/api/keys/test') {
          window.keyTests.push(JSON.parse(init.body));
          return Promise.resolve(Response.json({ ok: true, check: 'models', models: ['fixture-model'] }));
        }
        if (String(url) === '/api/config' && init.method === 'PUT' && String(init.body).includes('"xai"')) {
          window.keySaves++;
          if (window.rejectKeySave) return Promise.resolve(Response.json({ error: 'Fixture save rejected' }, { status: 503 }));
        }
        return original(url, init);
      };
      return true;
    })()`);
    await click("You");
    await click("Settings");
    await expect.poll(() => evaluate(`(() => {
      const change = document.querySelector('[data-saved-api-key="xaiApi"] button[aria-expanded="false"]');
      change?.click();
      return Boolean(change);
    })()`), { timeout: 10_000 }).toBe(true);
    await expect.poll(() => evaluate(`document.querySelector('[data-api-key-row="xai"]') !== null`), { timeout: 10_000 }).toBe(true);

    await expect.poll(() => evaluate(`${testButton}?.disabled ?? null`), { timeout: 10_000 }).toBe(false);
    await click("Test");
    await expect.poll(() => evaluate("window.keyTests")).toEqual([{ provider: "xai" }]);
    await expect.poll(verdict).toBe("Saved key: Model catalog reachable: fixture-model. Authentication and chat not verified.");

    await type("  fixture-draft-key  ");
    await enter();
    await expect.poll(() => evaluate(`${input}?.value ?? null`), { timeout: 10_000 }).toBe("");
    await expect.poll(() => evaluate("window.keyTests")).toEqual([{ provider: "xai" }, { provider: "xai" }]);
    expect(await evaluate("window.keySaves")).toBe(1);

    await type("not a key at all");
    await enter();
    await expect.poll(rowText, { timeout: 10_000 }).toContain("That doesn't look like an API key");
    expect(await evaluate("window.keySaves")).toBe(1);
    mkdirSync(evidenceDir, { recursive: true });
    await ui("screenshot", info.ui, "--out", join(evidenceDir, "provider-key-refused.png"));

    await type("fixture-replacement-key");
    await evaluate("window.rejectKeySave = true");
    await enter();
    await expect.poll(rowText, { timeout: 10_000 }).toContain("Fixture save rejected");
    await expect.poll(() => evaluate(`${input}?.value ?? null`), { timeout: 10_000 }).toBe("fixture-replacement-key");
    await evaluate("window.rejectKeySave = false");
    await click("xAI API key");
    await enter();
    await expect.poll(() => evaluate(`${input}?.value ?? null`), { timeout: 10_000 }).toBe("");
    await expect.poll(() => evaluate("window.keyTests.length")).toBe(3);
    await expect.poll(verdict).toBe("Saved key: Model catalog reachable: fixture-model. Authentication and chat not verified.");
    await waitForExit(launched.child, { signal: "SIGINT", graceMs: 30_000 });
    expect(launched.child.exitCode).toBe(0);
    expect(existsSync(info.dataDir)).toBe(false);
  }, LAUNCH_TIMEOUT_MS + 180_000);

  run("sends a turn from the composer and shows the reply and each scripted call in plain words", async () => {
    launched = await launch(["--tool-calls", TOOL_CALLS]);
    const { info } = launched;
    expect(info.ui).toBe(join(info.dataDir, "ui.json"));
    expect(existsSync(info.ui)).toBe(true);
    const handle = JSON.parse(readFileSync(info.ui, "utf8"));
    expect(handle).toMatchObject({ url: info.url, previewUrl: info.previewUrl, botId: info.botId, home: info.dataDir, session: `laterdog-ui-${new URL(info.url).port}` });
    expect(existsSync(handle.binary)).toBe(true);

    const dry = await ui("flag", info.ui, "--set", "features.showToolCalls=true", "--dry-run");
    expect(dry).toMatchObject({ ok: true, dryRun: true, patch: { features: { showToolCalls: true } } });
    const flagged = await ui("flag", info.ui, "--set", "features.showToolCalls=true");
    expect(flagged).toMatchObject({ ok: true, features: { showToolCalls: true } });
    expect(flagged.features).toMatchObject({ skillAuthoring: true });

    const savedBot = async () => (await fetch(`${info.url}/api/bots`).then((response) => response.json())).bots.find((bot: any) => bot.id === info.botId);
    const originalBot = await savedBot();
    const threadModel = async () => (await savedBot()).tasks.find((task: any) => task.threadId === originalBot.threadId).modelSelection.model;
    const originalModel = originalBot.modelSelection.model;
    const models = await runControlLaterDog(["models", "--url", info.url]) as any;
    const options = models.instances.find((instance: any) => instance.instanceId === originalBot.modelSelection.instanceId).models.options;
    const rows = "[...document.querySelectorAll('[data-model-picker-content] [data-model-menu] [data-model-option]')]";
    const trigger = "document.querySelector('[data-chathead-controls] [data-tour=model]')";
    const openPicker = async () => {
      await expect.poll(async () => (await ui("eval", info.ui, "--js", `!document.querySelector('[data-model-picker-content]') && !!${trigger}`)).result, { timeout: 10_000 }).toBe(true);
      await ui("eval", info.ui, "--js", `${trigger}.click(); true`);
      await expect.poll(async () => (await ui("eval", info.ui, "--js", `${rows}.length`)).result, { timeout: 10_000 }).toBeGreaterThan(1);
    };
    const pickRow = async (label: string) => {
      const row = `${rows}.find(b => b.querySelector('span').textContent === ${JSON.stringify(label)})`;
      if (!(await ui("eval", info.ui, "--js", `!!${row}`)).result) await ui("eval", info.ui, "--js", "document.querySelector('[data-model-picker-content] [data-model-more]').click(); true");
      await expect.poll(async () => (await ui("eval", info.ui, "--js", `!!${row}`)).result, { timeout: 10_000 }).toBe(true);
      await ui("eval", info.ui, "--js", `${row}.click(); true`);
    };
    await openPicker();
    expect((await ui("eval", info.ui, "--js", "document.querySelector('[aria-label=\"Apply model changes to\"]') === null")).result).toBe(true);
    const labels = (await ui("eval", info.ui, "--js", `${rows}.map(b => b.querySelector('span').textContent)`)).result as string[];
    const originalLabel = options.find((option: any) => option.id === originalModel).label;
    const nextModel = options.find((option: any) => option.id !== originalModel && labels.includes(option.label));
    expect(labels).toContain(originalLabel);
    expect(nextModel).toBeDefined();
    mkdirSync(evidenceDir, { recursive: true });
    await ui("screenshot", info.ui, "--out", join(evidenceDir, "model-picker.png"));
    await pickRow(nextModel.label);
    await expect.poll(async () => (await savedBot()).modelSelection.model, { timeout: 10_000 }).toBe(nextModel.id);
    expect(await threadModel()).toBe(nextModel.id);
    expect((await savedBot()).approvalMode).toBe(originalBot.approvalMode);
    await openPicker();
    await pickRow(originalLabel);
    await expect.poll(async () => (await savedBot()).modelSelection.model, { timeout: 10_000 }).toBe(originalModel);
    expect(await threadModel()).toBe(originalModel);
    expect((await savedBot()).approvalMode).toBe(originalBot.approvalMode);

    const before = await ui("snapshot", info.ui, "--interactive");
    expect(before.ok).toBe(true);
    const [composer, ...moreComposers] = refsNamed(before, "Message Pepper", "textbox");
    expect(composer).toMatch(/^@e\d+$/);
    expect(moreComposers).toEqual([]);
    expect(before.snapshot).not.toContain(REPLY);

    const typed = await ui("type", info.ui, "--ref", composer, "--text", "hello");
    expect(typed).toMatchObject({ ok: true, target: composer, typed: "hello" });
    const pressed = await ui("press", info.ui, "--keys", "Enter");
    expect(pressed).toMatchObject({ ok: true, pressed: "Enter" });

    const settled = await ui("wait-settle", info.ui, "--timeout", "60");
    expect(settled).toMatchObject({ ok: true, status: "settled", browser: { state: "networkidle" }, renderer: { rendered: true } });
    expect((settled.bots as Array<{ busy: boolean }>).every((bot) => !bot.busy)).toBe(true);

    const after = await ui("snapshot", info.ui);
    expect(after.ok).toBe(true);
    const tree = after.snapshot as string;
    const transcriptStart = tree.indexOf('log "Conversation with Pepper"');
    expect(transcriptStart).toBeGreaterThan(-1);
    const transcript = tree.slice(transcriptStart);
    expect(transcript).toContain('StaticText "hello"');
    expect(transcript).toContain(`StaticText "${REPLY}"`);
    const scripted = JSON.parse(TOOL_CALLS) as Array<{ input: { command: string }; ok: boolean }>;
    expect(transcript).not.toContain("Tool details");
    for (const call of scripted) expect(transcript).not.toContain(call.input.command);
    expect(transcript).toContain(`button "Tried ${scripted.length} things"`);
    expect(transcript.indexOf(`button "Tried ${scripted.length} things"`)).toBeLessThan(transcript.indexOf(`StaticText "${REPLY}"`));
    expect(transcript).not.toContain("tool calls");
    expect(transcript).not.toMatch(/\bBash\b/);
    expect(tree).not.toContain("Not logged in");
    expect(tree).not.toContain("Execution timeline");

    const panelText = async () => (await ui("eval", info.ui, "--js", "document.querySelector('[data-work-panel]')?.textContent ?? null")).result as string | null;
    const stepStates = async () => (await ui("eval", info.ui, "--js", "JSON.stringify(Array.from(document.querySelectorAll('[data-work-panel] [data-step-id]')).map(row => row.hasAttribute('data-failed') ? 'Failed' : 'Completed'))")).result as string;
    await ui("click", info.ui, "--name", `Tried ${scripted.length} things`);
    await expect.poll(panelText, { timeout: 10_000 }).toContain("What Pepper did");
    await expect.poll(stepStates, { timeout: 10_000 }).toBe(JSON.stringify([...scripted].reverse().map((call) => (call.ok ? "Completed" : "Failed"))));
    expect((await ui("eval", info.ui, "--js", "document.querySelectorAll('[data-work-panel] [data-step-id][data-failed]').length")).result).toBe(scripted.filter((call) => !call.ok).length);
    expect(await panelText()).toContain("Didn't work");
    await ui("eval", info.ui, "--js", "document.querySelector('[data-work-panel] [data-step-id][data-failed]').click(); true");
    await expect.poll(panelText, { timeout: 10_000 }).toContain(scripted.find((call) => !call.ok)!.input.command);
    expect(await panelText()).toContain("What it ran");
    for (let tries = 0; tries < 3 && (await panelText()) !== null; tries += 1) await ui("press", info.ui, "--keys", "Escape");
    expect(await panelText()).toBeNull();

    expect(await runControlLaterDog(["doctor", "--url", info.url])).toMatchObject({ ok: true });
    await expect(ui("click", info.ui, "--name", "Deliberately missing QA control")).rejects.toThrow("no element is named");

    await ui("eval", info.ui, "--js", `(() => {
      const late = document.createElement("button");
      late.textContent = "Late QA control";
      late.setAttribute("aria-label", "Late QA control");
      late.style.cssText = 'position:fixed;top:0;left:0;z-index:2147483647';
      setTimeout(() => document.body.appendChild(late), 1500);
      return "planted";
    })()`);
    expect(await ui("click", info.ui, "--name", "Late QA control")).toMatchObject({ ok: true });
    await ui("eval", info.ui, "--js", `document.querySelector('[aria-label="Late QA control"]').remove()`);

    mkdirSync(evidenceDir, { recursive: true });
    const shotPath = join(evidenceDir, "chat-ui.png");
    const shot = await ui("screenshot", info.ui, "--out", shotPath);
    expect(shot).toMatchObject({ ok: true, path: shotPath });
    const png = readFileSync(shotPath);
    expect(png.length).toBeGreaterThan(1_000);
    expect(png.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

    const logs = await ui("console", info.ui);
    expect(logs.ok).toBe(true);
    expect((logs.messages as Array<{ type: string; text: string }>).filter((message) => message.type === "error")).toEqual([]);
    const title = await ui("eval", info.ui, "--js", "document.title");
    expect(title).toMatchObject({ ok: true, result: "Isolated later.dog Chat" });

    await waitForExit(launched.child, { signal: "SIGINT", graceMs: 30_000 });
    expect(launched.child.exitCode).toBe(0);
    expect(existsSync(info.dataDir)).toBe(false);
    expect(existsSync(info.logPath)).toBe(true);
    await expect(ui("snapshot", info.ui)).rejects.toThrow("could not read the ui handle");
  }, LAUNCH_TIMEOUT_MS + 120_000);
});
