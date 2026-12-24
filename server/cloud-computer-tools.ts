import type { ValidateFunction } from "ajv";
import { isolatedRemoteCommand, runCommand, screenshotBoat, servedByComputers } from "./computers.ts";
import { clickGuardEnabled, clickWatchEnabled, desktopToolsEnabled, keyWatchEnabled, settledInputsEnabled, type AppConfig } from "./config.ts";
import { CONTROL_REFUSAL_PLAIN } from "./control-client.ts";
import { compileToolSchema, schemaProblems } from "./mcp-schema-validator.ts";
import { COMPUTER_COMMAND_MAX_CHARS } from "./laterdog/computer-command.ts";
import { COMPUTER_KEPT_WORDS } from "./laterdog/computer-kept.ts";
import { resolveUses, VAULT_OWNER_ONLY, type VaultItems } from "./laterdog/vault-commands.ts";
import { capturedValue, maskValues, secretNameProblem, vaultFingerprint, VAULT_CAPTURE_SCHEMA, VAULT_USES_SCHEMA, wrapVaultCommand } from "./laterdog/vault-refs.ts";
import { closeTabsScript, parseTargets, splitTabListing, TAB_TRACKED_TOOLS, withTabListing, type Opened } from "./laterdog/cloud-tabs.ts";
import type { TabListing, TabWatch } from "./laterdog/tab-keeper.ts";
import { asksForPassword, fillSecureField, parseSecureFormInput, SECURE_FORM_TOOLS, secureFormRequestedText, type SecureFormDesk } from "./laterdog/secure-form.ts";
import { TAKEOVER_TOOL_WORDS } from "./laterdog/takeover.ts";
import type { SecureFormResult } from "../shared/secure-form.ts";
import { dragOnto, imageFromOutput, insidePicture, pictureParts, pointerTo, scaled, screenSizeCommand, SCREENSHOT_COMMAND, zoomCommand } from "./laterdog/screen-scale.ts";
import { keyPressCommand } from "./laterdog/key-names.ts";
import { agentTab, OPEN_OPTIONS, type ExecResult, openUrlCommand, PAGE_TOOL_NAMES, PAGE_TOOLS, pageToolsEnabled, readAgentAnswer, runPageAgent, type RemoteExec } from "./laterdog/page-tools.ts";
import { refusedBeforeSending, type CommandTicket, type DogCommands } from "./laterdog/unanswered-commands.ts";
import { abortableWait, RUN_ACTIONS_TOOL, runActions } from "./laterdog/action-run.ts";
import { thenSayUnsent, UNSENT_NOTICE_SCRIPT } from "./laterdog/unsent-notice.ts";
import { leftRunningNote, newExecMark, takeLeftRunning, watchLeftRunning, type LeftRunning } from "./laterdog/left-running.ts";
import { refuseSleepPoll } from "./laterdog/sleep-poll.ts";
import { BOX_SCREEN, screenInputKey, screenInputs, sentInput, type ScreenStep } from "./laterdog/screen-input.ts";
import { withEgressExports, type EgressCommand } from "./laterdog/egress-command.ts";
import { readingPlan, sendWatched, SUBMIT_PLAN, watchPlan, type ScreenAnswer, type ScreenLook, type Sight } from "./laterdog/settled-screen.ts";
import type { ScreenSeen } from "./laterdog/screen-input.ts";
import { clickWatch, InputRefused, type ClickChat, type ClickWatch } from "./laterdog/click-target.ts";
import { DESKTOP_TOOL_NAMES, DESKTOP_TOOLS, runDesktopTool } from "./laterdog/desktop-tree.ts";

export type { RemoteExec };

const PAGE_TRACKED_TOOLS: ReadonlySet<string> = new Set(["page_open", "page_click", "page_press", "page_back"]);
export const EGRESS_TOOLS: ReadonlySet<string> = new Set(["exec", "open_url", "run_actions", ...PAGE_TOOL_NAMES]);
export const exportsEgressProxy = (tool: string, onBoxScreen: boolean): boolean => EGRESS_TOOLS.has(tool) && (tool === "exec" || !onBoxScreen);

const coordinate = { type: "integer", minimum: 0, maximum: 32767 };
const tool = (name: string, description: string, properties: Record<string, unknown> = {}, required: string[] = []) =>
  ({ name, description, inputSchema: { type: "object", properties, required, additionalProperties: false } });
export const CLOUD_COMPUTER_TOOLS = [
  tool("screenshot", "See the assigned cloud desktop, scaled to at most 1024 pixels wide on later.dog's own cloud computers. The other computer tools use this image's coordinates."),
  tool("get_screen_size", "Get the width and height of the screenshot image, the coordinates the other computer tools use."),
  tool("zoom", "See one region of the cloud desktop at full detail, to read what the screenshot shows too small. x, y, width and height are in screenshot coordinates; the picture is at most 1024 pixels wide and its own coordinates are not the ones the other tools use.", { x: coordinate, y: coordinate, width: { type: "integer", minimum: 8, maximum: 32767 }, height: { type: "integer", minimum: 8, maximum: 32767 } }, ["x", "y", "width", "height"]),
  tool("click", "Click a point on the cloud desktop.", { x: coordinate, y: coordinate, button: { type: "string", enum: ["left", "middle", "right"] }, count: { type: "integer", minimum: 1, maximum: 3 } }, ["x", "y"]),
  tool("move", "Move the cloud mouse pointer.", { x: coordinate, y: coordinate }, ["x", "y"]),
  tool("drag", "Drag on the cloud desktop.", { x: coordinate, y: coordinate, to_x: coordinate, to_y: coordinate }, ["x", "y", "to_x", "to_y"]),
  tool("type_text", "Type Unicode text into the focused cloud application.", { text: { type: "string", maxLength: 4000 } }, ["text"]),
  tool("key_press", "Press an X11 key or shortcut.", { key: { type: "string", pattern: "^[A-Za-z0-9_+]+$", minLength: 1, maxLength: 100 } }, ["key"]),
  tool("scroll", "Scroll at a point on the cloud desktop.", { x: coordinate, y: coordinate, direction: { type: "string", enum: ["up", "down", "left", "right"] }, amount: { type: "integer", minimum: 1, maximum: 30 } }, ["x", "y", "direction"]),
  RUN_ACTIONS_TOOL,
  tool("open_url", "Open an HTTP or HTTPS URL in your tab of the cloud computer's browser. Tabs you open close when your turn ends, except the one on screen.", { url: { type: "string", pattern: "^https?://", maxLength: 2000 }, ...OPEN_OPTIONS }, ["url"]),
  tool("exec", "Run a shell command on the assigned cloud computer. One call gets about two minutes and is for commands that finish; check on work with short calls that do not begin with sleep, and to wait for work, run it with run_on_computer and wait on its run_id. Something that must keep running after the call (a server, tunnel, watcher or preview link) goes through run_on_computer, which keeps the computer awake while it runs; what an exec command leaves running stops when the computer sleeps. " + COMPUTER_KEPT_WORDS + " A file the person attached to the chat is copied to ~/attachments when a command names it. For a token, password or key, pass vault items by name with vault and keep a printed one with vault_capture; never echo, cat or generate a secret in the command itself.", {
    command: { type: "string", minLength: 1, maxLength: COMPUTER_COMMAND_MAX_CHARS },
    vault: VAULT_USES_SCHEMA,
    vault_capture: VAULT_CAPTURE_SCHEMA,
  }, ["command"]),
  ...SECURE_FORM_TOOLS,
];
export function computerToolsFor(cfg: AppConfig): typeof CLOUD_COMPUTER_TOOLS {
  const tools = pageToolsEnabled(cfg) ? [...CLOUD_COMPUTER_TOOLS, ...PAGE_TOOLS] : CLOUD_COMPUTER_TOOLS;
  return desktopToolsEnabled(cfg) ? [...tools, ...DESKTOP_TOOLS] : tools;
}
export const CLOUD_COMPUTER_NOT_READY = "The cloud computer is not ready. This call was not performed. Take a fresh screenshot in a moment.";
const SECURE_FORMS_UNAVAILABLE = `Secure Forms are not available in this conversation. Ask the person with ${TAKEOVER_TOOL_WORDS} instead.`;
const UNKNOWN_TOOL = "Unknown cloud computer tool. Use one of the advertised computer tools.";
const quote = (value: string) => "'" + value.replace(/'/g, "'\\''") + "'";
const buttons: Record<string, number> = { left: 1, middle: 2, right: 3 };
const scrollButtons: Record<string, number> = { up: 4, down: 5, left: 6, right: 7 };

let validators: Map<string, ValidateFunction> | undefined;

export function cloudComputerCallProblem(name: unknown, args: unknown): string | null {
  validators ??= new Map([...CLOUD_COMPUTER_TOOLS, ...PAGE_TOOLS, ...DESKTOP_TOOLS].map(entry => [entry.name, compileToolSchema(entry.inputSchema)]));
  const validate = typeof name === "string" ? validators.get(name) : undefined;
  if (!validate) return UNKNOWN_TOOL;
  if (!args || typeof args !== "object" || Array.isArray(args)) return "Tool arguments must be a JSON object that matches the advertised input schema.";
  if (!validate(args)) return `Tool arguments do not match the advertised input schema: ${schemaProblems(validate.errors, 3, args).join("; ")}.`;
  return null;
}

export type CloudComputerResult = {
  content: Array<{ type: "text"; text: string } | { type: "image"; mimeType: string; data: string }>;
  isError?: boolean;
};

export async function runCloudComputerTool(
  cfg: AppConfig,
  boxId: string,
  name: string,
  args: Record<string, unknown>,
  signal: AbortSignal,
  tabs?: TabWatch,
  vault?: VaultItems,
  ownExec?: RemoteExec,
  checkpoint?: () => Promise<string | null>,
  commandCwd?: string,
  leftRunning?: (found: LeftRunning) => void,
  proxy?: EgressCommand,
  ticket?: CommandTicket,
  inputs?: ScreenStep,
  look?: ScreenLook,
  inRun?: boolean,
  clicks?: ClickWatch,
): Promise<CloudComputerResult> {
  const exec: RemoteExec = ownExec ?? ((command, abort) => runCommand(cfg, boxId, isolatedRemoteCommand(command), { signal: abort }));
  const fullSize = !ownExec && !servedByComputers(boxId);
  const problem = cloudComputerCallProblem(name, args);
  if (problem) return { isError: true, content: [{ type: "text", text: problem }] };
  signal.throwIfAborted();
  if (clicks && name !== "exec" && name !== "run_actions") {
    const call = clicks(name, args, inRun);
    try {
      return call.done(await runCloudComputerTool(cfg, boxId, name, args, signal, tabs, vault, call.through(exec), checkpoint, commandCwd, leftRunning, proxy, ticket, inputs, look, inRun));
    } catch (error) {
      if (!(error instanceof InputRefused)) throw error;
      ticket?.notSent();
      const held = await checkpoint?.();
      return held ? { isError: true, content: [{ type: "text", text: held }] } : error.show();
    }
  }
  const watch = fullSize ? undefined : look;
  if (name === "run_actions") {
    const reading = watch && { ...watch, reading: readingPlan(args.steps as Array<Record<string, unknown>>) };
    return runActions({
      steps: args.steps as Array<Record<string, unknown> & { action: string }>,
      reading: args.reading as "page" | "screenshot" | undefined,
      pageTools: pageToolsEnabled(cfg),
      problem: cloudComputerCallProblem,
      run: (step, stepArgs) => {
        const act = (stepTicket?: CommandTicket, report?: (seen: ScreenSeen) => void) => runCloudComputerTool(cfg, boxId, step, stepArgs, signal, tabs, vault, ownExec, undefined, undefined, undefined, undefined, stepTicket,
          undefined, step === "screenshot" && reading ? { ...reading, report } : undefined, true, clicks);
        return inputs ? inputs(step, stepArgs, act) : act();
      },
      checkpoint,
      wait: abortableWait(signal),
    });
  }
  const input = sentInput(exec, screenInputKey(boxId, name, args) === null ? undefined : ticket);
  if (PAGE_TOOL_NAMES.has(name)) {
    if (!pageToolsEnabled(cfg)) return { isError: true, content: [{ type: "text", text: UNKNOWN_TOOL }] };
    const tracked = tabs && PAGE_TRACKED_TOOLS.has(name) ? tabs : undefined;
    const listed: { tabs?: TabListing } = {};
    const pageExec: RemoteExec = tracked ? async (command, abort) => {
      const raw = await input.send(withTabListing(command), abort);
      const split = splitTabListing(raw.stdout);
      listed.tabs = { before: split.before, after: split.targets };
      return { ...raw, stdout: split.stdout };
    } : input.send;
    const page = await runPageAgent(pageExec, name, args, signal, tracked && name === "page_open" ? choose(tracked) : undefined, inRun);
    signal.throwIfAborted();
    if (tracked && listed.tabs) await keepTidy(tracked, listed.tabs, page.tab ? { id: page.tab, keep: args.keep_open === true } : null, exec, signal);
    return input.noted(page.result);
  }
  if (DESKTOP_TOOL_NAMES.has(name)) {
    if (!desktopToolsEnabled(cfg)) return { isError: true, content: [{ type: "text", text: UNKNOWN_TOOL }] };
    const read = await runDesktopTool(exec, name, args, signal, { fullSize });
    signal.throwIfAborted();
    return read;
  }
  if (name === "screenshot" && fullSize) {
    const shot = await screenshotBoat(cfg, "", boxId, { signal, nativeSize: true });
    signal.throwIfAborted();
    return { content: pictureParts(shot.png) };
  }
  if (name === "screenshot" && watch?.reading) {
    const { raw, answer } = await sendWatched(exec, "true", watch.reading, watch, signal);
    if (!answer) return screenshotFailed(raw);
    if (!answer.unread) {
      watch.report?.(answer.seen);
      return { content: answer.content };
    }
  }
  if (name === "screenshot" || name === "zoom") {
    const shot = await exec(name === "zoom" ? zoomCommand(args as { x: number; y: number; width: number; height: number }, fullSize) : SCREENSHOT_COMMAND, signal);
    signal.throwIfAborted();
    const data = shot.ok ? imageFromOutput(shot.stdout) : null;
    if (!data) return screenshotFailed(shot);
    return { content: name === "zoom" ? [{ type: "image", mimeType: "image/jpeg", data }] : pictureParts(data) };
  }
  const a = args;
  const mouse = pointerTo(a.x, a.y);
  let command: string;
  switch (name) {
    case "get_screen_size": command = screenSizeCommand(fullSize); break;
    case "click": command = scaled(`${mouse} && xdotool click --repeat ${a.count ?? 1} --delay 100 ${buttons[String(a.button ?? "left")]}`, fullSize); break;
    case "move": command = scaled(mouse, fullSize); break;
    case "drag": command = scaled(`${insidePicture(a.to_x, a.to_y)} && ${mouse} && xdotool mousedown 1 && { { ${dragOnto(a.to_x, a.to_y)}; } || { xdotool mouseup 1; echo "The drag did not finish." >&2; false; }; } && xdotool mouseup 1`, fullSize); break;
    case "type_text": command = `printf %s ${quote(Buffer.from(String(a.text)).toString("base64"))} | base64 -d | xclip -selection clipboard && xdotool key --clearmodifiers ctrl+v`; break;
    case "key_press": command = keyPressCommand(String(a.key)); break;
    case "scroll": command = scaled(`${mouse} && xdotool click --repeat ${a.amount ?? 3} --delay 80 ${scrollButtons[String(a.direction)]}`, fullSize); break;
    case "open_url": command = openUrlCommand(String(a.url), tabs ? choose(tabs) : undefined, a.new_tab === true, pageToolsEnabled(cfg)); break;
    case "exec": {
      command = commandCwd ? "cd -- " + quote(commandCwd) + " || exit 1\n" + String(a.command) : String(a.command);
      const run = async (wrapped: string, abort: AbortSignal): Promise<ExecResult & { left_running?: string }> => {
        await ticket?.send();
        if (abort.aborted) {
          ticket?.notSent();
          abort.throwIfAborted();
        }
        const mark = ownExec ? "" : newExecMark();
        let raw: ExecResult;
        try {
          raw = ownExec ? await ownExec(proxy ? withEgressExports(wrapped, proxy) : wrapped, abort)
            : await runCommand(cfg, boxId, isolatedRemoteCommand(`${UNSENT_NOTICE_SCRIPT}\n${watchLeftRunning(wrapped, mark)}`, proxy), { signal: abort });
        } catch (error) {
          if (refusedBeforeSending(error)) ticket?.notSent();
          throw error;
        }
        ticket?.saw(raw);
        if (ownExec) return raw;
        const left = takeLeftRunning(raw.stderr, mark);
        if (!left.processes.length) return raw;
        leftRunning?.({ via: "exec", computer: boxId, command: String(a.command), processes: left.processes });
        return { ...raw, stderr: left.stderr, left_running: leftRunningNote(left.processes) };
      };
      if (a.vault === undefined && a.vault_capture === undefined) {
        const raw = await run(command, signal);
        signal.throwIfAborted();
        return { isError: !raw.ok, content: [{ type: "text", text: JSON.stringify(raw) }] };
      }
      return execWithVault(run, { ...a, command }, signal, vault);
    }
    default: return { isError: true, content: [{ type: "text", text: "Unknown cloud computer tool." }] };
  }
  const tracked = tabs && TAB_TRACKED_TOOLS.has(name) ? tabs : undefined;
  const line = tracked ? withTabListing(command) : command;
  const plan = watch ? watchPlan(name, a) : null;
  const watched = plan ? await sendWatched(input.send, line, plan, watch!, signal) : null;
  const raw = watched ? watched.raw : await input.send(line, signal);
  signal.throwIfAborted();
  let result = raw;
  let listing: TabListing | null = null;
  if (tracked) {
    const split = splitTabListing(raw.stdout);
    result = { ...raw, stdout: split.stdout };
    listing = { before: split.before, after: split.targets };
  }
  const answer = name === "open_url" ? readAgentAnswer(result.stdout) : null;
  const tab = agentTab(answer);
  if (tracked && listing) await keepTidy(tracked, listing, tab ? { id: tab, keep: a.keep_open === true } : null, exec, signal);
  if (name === "open_url") return withScreen(openedResult(result.ok, answer, Boolean(watched?.answer)), watched?.answer, watch);
  return input.noted(withScreen({ isError: !result.ok, content: [{ type: "text", text: JSON.stringify(result) }] }, watched?.answer, watch));
}

function withScreen(result: CloudComputerResult, screen: ScreenAnswer | null | undefined, look: ScreenLook | undefined): CloudComputerResult {
  if (!screen || result.isError) return result;
  look?.report?.(screen.seen);
  return { ...result, content: [...result.content, ...screen.content] };
}

function screenshotFailed(shot: ExecResult): CloudComputerResult {
  return { isError: true, content: [{ type: "text", text: `The screenshot failed: ${(shot.stderr || shot.stdout).trim().slice(-300) || `exit ${shot.exitCode}`}` }] };
}

function choose(tabs: TabWatch) {
  try { return tabs.choose(); } catch { return undefined; }
}

async function keepTidy(tabs: TabWatch, listing: TabListing, opened: Opened | null, exec: RemoteExec, signal: AbortSignal): Promise<void> {
  let doomed: string[] = [];
  try { doomed = tabs.seen(listing, opened); } catch { return; }
  if (!doomed.length) return;
  const closed = await exec(closeTabsScript(doomed), signal).catch(() => null);
  if (closed?.ok) try { tabs.closed(parseTargets(closed.stdout)); } catch {}
}

function openedResult(ok: boolean, answer: ReturnType<typeof readAgentAnswer>, shown: boolean): CloudComputerResult {
  if (answer?.ok) {
    const where = answer.opened ? "a new tab" : "your tab";
    return { content: [{ type: "text", text: `${answer.text ? `${answer.text}. ` : ""}Opened in ${where}${shown ? "." : "; take a screenshot to see it before acting."}` }] };
  }
  if (answer) return { isError: true, content: [{ type: "text", text: answer.error ?? "The page did not open." }] };
  if (ok) return { content: [{ type: "text", text: `Browser launch requested. Page loading is not confirmed${shown ? "." : "; inspect the screen before continuing."}` }] };
  return { isError: true, content: [{ type: "text", text: "The browser could not be asked to open the page." }] };
}

async function execWithVault(run: RemoteExec, a: Record<string, unknown>, signal: AbortSignal, vault: VaultItems | undefined): Promise<CloudComputerResult> {
  const refuse = (text: string): CloudComputerResult => ({ isError: true, content: [{ type: "text", text }] });
  if (!vault?.owner) return refuse(VAULT_OWNER_ONLY);
  const capture = a.vault_capture;
  if (capture !== undefined && secretNameProblem(capture)) return refuse(secretNameProblem(capture)!);
  const resolved = resolveUses(a.vault, vault);
  if (!resolved.ok) return refuse(resolved.error);
  const secrets = resolved.uses.map((use) => use.value);
  const raw = await run(wrapVaultCommand(String(a.command), resolved.uses, capture === undefined ? undefined : "-"), signal);
  signal.throwIfAborted();
  if (capture === undefined) return maskValues({ isError: !raw.ok, content: [{ type: "text", text: JSON.stringify(raw) }] }, secrets);
  const value = raw.ok ? capturedValue(raw.stdout) : null;
  const shown = { ...raw, stdout: "" };
  if (value === null) {
    return maskValues({ isError: true, content: [{ type: "text", text: JSON.stringify({ ...shown, vault_error: raw.ok ? `The command printed nothing to keep, so ${String(capture)} was not saved.` : `The command failed, so ${String(capture)} was not saved.` }) }] }, [...secrets, raw.stdout.trim()].filter(Boolean));
  }
  const saved = vault.save(capture as string, value, vault.by);
  return maskValues({ content: [{ type: "text", text: JSON.stringify({ ...shown, vault_saved: { name: capture, fingerprint: vaultFingerprint(value), replaced: saved.replaced } }) }] }, [...secrets, value]);
}

export async function cloudComputerRpc(
  request: { method?: unknown; params?: unknown } | null | undefined,
  deps: {
    cfg: AppConfig;
    boxId(): string | null | undefined;
    gate(): Promise<{ held: boolean; blockedReason?: string }>;
    assertActive(): void;
    signal: AbortSignal;
    secureForms?: SecureFormDesk;
    lookFirst?(asked: { label: string; site: string }): Promise<string | null>;
    tabs?: (boxId: string, tool: string, onScreen: boolean) => TabWatch;
    vault?: VaultItems;
    workingFolder?(boxId: string): Promise<{ cwd: string; save(): Promise<void> }>;
    attachments?(boxId: string, command: string): Promise<string>;
    screen?: RemoteExec;
    screenCommands?: boolean;
    screenGate?(): Promise<{ held: boolean; blockedReason?: string }>;
    leftRunning?(found: LeftRunning): void;
    egress?(boxId: string, onBoxScreen: boolean): Promise<EgressCommand | undefined>;
    commands?: DogCommands;
    used?(tool: string, ok: boolean, seen?: ScreenSeen): void;
    sight?(): Sight;
    controlEpoch?(onScreen: boolean): string;
    chat?: ClickChat;
  },
): Promise<{ tools: typeof CLOUD_COMPUTER_TOOLS } | CloudComputerResult> {
  if (request?.method === "tools/list") {
    deps.assertActive();
    return { tools: computerToolsFor(deps.cfg) };
  }
  if (request?.method !== "tools/call") throw Object.assign(new Error("unsupported computer method"), { status: 400 });
  const params = (request.params && typeof request.params === "object" ? request.params : {}) as { name?: unknown; arguments?: unknown };
  const args = params.arguments ?? {};
  const problem = cloudComputerCallProblem(params.name, args);
  if (problem) return { isError: true, content: [{ type: "text", text: problem }] };
  const sleeping = params.name === "exec" ? refuseSleepPoll((args as { command?: unknown }).command) : null;
  if (sleeping) return { isError: true, content: [{ type: "text", text: sleeping }] };
  if (params.name === "request_secure_form") {
    deps.assertActive();
    const desk = deps.secureForms;
    if (!desk) return { isError: true, content: [{ type: "text", text: SECURE_FORMS_UNAVAILABLE }] };
    const input = parseSecureFormInput(args as Record<string, unknown>);
    const tried = String((args as { tried?: unknown }).tried ?? "").trim();
    if (!("error" in input) && !tried && deps.lookFirst && asksForPassword(input.fields)) {
      const first = await deps.lookFirst({ label: input.title, site: input.host });
      deps.assertActive();
      if (first) return { content: [{ type: "text", text: first }] };
    }
    const opened = "error" in input ? input : desk.open(input);
    if ("error" in opened) return { isError: true, content: [{ type: "text", text: opened.error }] };
    const text = secureFormRequestedText(opened.formId);
    return { content: [{ type: "text", text }] };
  }
  if (params.name === "secure_form_result") {
    deps.assertActive();
    if (!deps.secureForms) return { isError: true, content: [{ type: "text", text: SECURE_FORMS_UNAVAILABLE }] };
    const { form_id: formId, result, site_said: said } = args as { form_id: string; result: SecureFormResult; site_said?: string };
    const answered = deps.secureForms.result(formId, result, said);
    return { ...(answered.ok ? {} : { isError: true }), content: [{ type: "text", text: answered.text }] };
  }
  const onScreen = params.name === "exec" && deps.screenCommands !== true ? undefined : deps.screen;
  const gate = onScreen && deps.screenGate ? deps.screenGate : deps.gate;
  const control = await gate();
  deps.assertActive();
  if (control.held) return { isError: true, content: [{ type: "text", text: control.blockedReason || CONTROL_REFUSAL_PLAIN }] };
  const boxId = deps.boxId() ?? (onScreen ? "personal-box" : undefined);
  if (!boxId) return { isError: true, content: [{ type: "text", text: CLOUD_COMPUTER_NOT_READY }] };
  const route = deps.egress ? await deps.egress(boxId, Boolean(onScreen)).catch(() => undefined) : undefined;
  if (deps.egress) deps.assertActive();
  const checkpoint = async () => {
    const now = await gate();
    deps.assertActive();
    return now.held ? now.blockedReason || CONTROL_REFUSAL_PLAIN : null;
  };
  const look: ScreenLook | undefined = settledInputsEnabled(deps.cfg) && (Boolean(onScreen) || servedByComputers(boxId))
    ? { sight: deps.sight?.() ?? "unsure", epoch: () => deps.controlEpoch?.(Boolean(onScreen)) ?? "", held: async () => await checkpoint() !== null }
    : undefined;
  const watching = clickWatchEnabled(deps.cfg);
  const switches = { watch: watching, guard: clickGuardEnabled(deps.cfg), keys: watching && keyWatchEnabled(deps.cfg) };
  const clicks = (switches.watch || switches.guard) && deps.chat && (Boolean(onScreen) || servedByComputers(boxId))
    ? clickWatch(deps.chat, onScreen ? BOX_SCREEN : boxId, () => deps.controlEpoch?.(Boolean(onScreen)) ?? "", switches)
    : undefined;
  if (params.name === "fill_secure_field") {
    if (!deps.secureForms) return { isError: true, content: [{ type: "text", text: SECURE_FORMS_UNAVAILABLE }] };
    const direct: RemoteExec = (command) =>
      onScreen ? onScreen(command, deps.signal) : runCommand(deps.cfg, boxId, isolatedRemoteCommand(command), { signal: deps.signal });
    const call = clicks?.("fill_secure_field", args as Record<string, unknown>);
    const send = call?.through(direct) ?? direct;
    let submitted: ScreenAnswer | null = null;
    const filled = await fillSecureField(args as Record<string, unknown>, deps.secureForms, async (command) => {
      if (!look || (args as { submit?: unknown }).submit !== true) return send(command, deps.signal);
      const { raw, answer } = await sendWatched(send, command, SUBMIT_PLAN, look, deps.signal);
      if (/^FIELD=(?:held|held-masked|chosen)$/m.test(raw.stdout) && !/^ENTER=withheld$/m.test(raw.stdout)) submitted = answer;
      return { ...raw, screenAttached: submitted !== null };
    }, !onScreen && !servedByComputers(boxId));
    deps.signal.throwIfAborted();
    deps.assertActive();
    const screen = submitted as ScreenAnswer | null;
    if (screen) deps.used?.("fill_secure_field", filled.ok, screen.seen);
    const reply: CloudComputerResult = { ...(filled.ok ? {} : { isError: true }), content: [{ type: "text", text: filled.text }, ...(screen?.content ?? [])] };
    return call?.done(reply) ?? reply;
  }
  const stillWanted = () => {
    if (deps.signal.aborted) return false;
    try { deps.assertActive(); return true; } catch { return false; }
  };
  const opened = params.name === "exec" ? deps.commands?.open(String((args as { command: unknown }).command), stillWanted) : undefined;
  if (opened && "refusal" in opened) return { isError: true, content: [{ type: "text", text: opened.refusal }] };
  const ticket = opened?.ticket;
  const inputs = screenInputs(deps.commands, onScreen ? BOX_SCREEN : boxId, stillWanted, deps.used);
  const toolScreen: RemoteExec | undefined = onScreen && params.name === "exec" ? (line, abort) => onScreen(thenSayUnsent(line), abort) : onScreen;
  const command = params.name === "exec" && !onScreen && deps.attachments ? await deps.attachments(boxId, String((args as { command: unknown }).command)) : undefined;
  const ran = command === undefined ? args as Record<string, unknown> : { ...args as Record<string, unknown>, command };
  const folder = params.name === "exec" && !onScreen ? await deps.workingFolder?.(boxId) : undefined;
  let delivered = false;
  let answered = false;
  try {
    let result: CloudComputerResult;
    try {
      if (folder) deps.assertActive();
      const proxy = exportsEgressProxy(params.name as string, Boolean(onScreen)) ? route : undefined;
      result = await inputs.step(params.name as string, ran, (inputTicket, report) => runCloudComputerTool(deps.cfg, boxId, params.name as string, ran, deps.signal,
        deps.tabs?.(boxId, params.name as string, Boolean(onScreen)), deps.vault, toolScreen, checkpoint, folder?.cwd, deps.leftRunning, proxy, inputTicket ?? ticket, inputs.step, look && { ...look, report }, undefined, clicks));
      deps.assertActive();
      answered = true;
    } catch (error) {
      await ticket?.close(false);
      throw error;
    } finally {
      await folder?.save();
    }
    delivered = !ticket || stillWanted();
    return result;
  } finally {
    await ticket?.close(delivered);
    await inputs.settle(answered);
  }
}
