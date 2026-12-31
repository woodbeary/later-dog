import { Children, createElement, isValidElement, type ComponentProps, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { Bot, InstanceInfo } from "@/state/store";
import { chatContextFigure, type ChatContextReading } from "@/lib/chat-context";
import type { EffortLevel } from "../../shared/wire";

const fixture = vi.hoisted(() => {
  vi.stubGlobal("window", {});
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} });
  return {
    cloudHome: false,
    ownerOrAdmin: true as boolean | null,
    values: [] as unknown[],
    index: 0,
    own: 0,
    instances: [] as InstanceInfo[],
    bots: [] as Bot[],
    dispatch: (() => {}) as (...args: unknown[]) => void,
    refreshModels: (() => Promise.resolve()) as (instanceId: string) => Promise<void>,
    refreshInstances: (() => Promise.resolve()) as () => Promise<void>,
    planUsage: null as unknown,
    usageEnabled: undefined as boolean | undefined,
    battery: undefined as unknown,
  };
});
vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useState: (initial: unknown) => {
    const index = fixture.index++;
    if (!(index in fixture.values)) fixture.values[index] = typeof initial === "function" ? initial() : initial;
    return [fixture.values[index], (next: unknown) => {
      fixture.values[index] = typeof next === "function" ? next(fixture.values[index]) : next;
    }];
  },
  useEffect: () => {},
}));
vi.mock("./MenuMotion", () => ({ useMenuMotion: (open: boolean) => ({ shown: open, closing: false, className: "" }) }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => fixture.ownerOrAdmin }));
vi.mock("@/state/store-selectors", async (original) => ({ ...await original<typeof import("@/state/store-selectors")>(), ...await (await import("@/testing/store-selectors")).selectorsOverMockedStore() }));
vi.mock("@/state/store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/state/store")>()),
  useStore: () => ({
    state: { instances: fixture.instances, bots: fixture.bots, modelVariantSessions: {}, config: { cloudHome: fixture.cloudHome, accountBattery: fixture.battery } },
    dispatch: fixture.dispatch,
    refreshInstances: fixture.refreshInstances,
    refreshModels: fixture.refreshModels,
  }),
}));

vi.mock("./PlanUsage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./PlanUsage")>()),
  usePlanUsage: ({ enabled = true }: { enabled?: boolean } = {}) => {
    fixture.usageEnabled = enabled;
    return { report: fixture.planUsage, loading: false, error: "", now: NOW, reload: () => Promise.resolve() };
  },
}));

const NOW = Date.UTC(2026, 9, 9, 12);
const { ModelEngineRail, ModelPicker, ModelVariantRow, SIMPLE_POPOVER_WIDTH } = await import("./ModelPicker");
const { AccountSwitcher, UsageRing } = await import("./AccountSwitcher");
const { SimpleModelPane } = await import("./SimpleModelPane");
const { InstanceProviderMark } = await import("./ProviderIcons");
const { AccountMenu } = await import("./AccountMenu");
const { ModelMenu } = await import("./ModelMenu");
const { EffortPanel } = await import("./EffortPanel");
const { SignInMark } = await import("./AccountCharge");

afterAll(() => vi.unstubAllGlobals());

type Node = ReactElement<Record<string, unknown> & { children?: ReactNode }>;
function nodes(value: ReactNode): Node[] {
  return Children.toArray(value).flatMap((child) => {
    if (!isValidElement(child)) return [];
    const node = child as Node;
    return [node, ...nodes(node.props.children)];
  });
}

type Option = InstanceInfo["models"]["options"][number];
const levels: EffortLevel[] = ["low", "medium", "high", "xhigh", "max"];
const claudeModels: Option[] = [
  { id: "claude-opus-5-5", label: "Opus 5.5" },
  { id: "claude-sonnet-5-5", label: "Sonnet 5.5" },
  { id: "claude-haiku-4-5-20251001", label: "Haiku 4.5" },
];
const claude = (authenticated = true, options: Option[] = claudeModels): InstanceInfo => ({
  instanceId: "claude", driverKind: "claudeAgent", displayName: "Claude", access: "subscription",
  snapshot: { state: "available", version: "2.1.300", authenticated },
  models: { default: "claude-opus-5-5", options },
  capabilities: { effortLevels: levels },
  authentication: { method: "paste-code", signOut: true },
  install: { command: { darwin: "npm i -g @anthropic-ai/claude-code", linux: "npm i -g @anthropic-ai/claude-code", win32: "npm i -g @anthropic-ai/claude-code" }, signInCommand: "claude" },
});
const engine = (instanceId: string, driverKind: string, displayName: string, access: InstanceInfo["access"], options: Option[]): InstanceInfo => ({
  instanceId, driverKind, displayName, access,
  snapshot: { state: "available", version: "1.0.0", authenticated: true },
  models: { default: options.find((option) => !option.custom)?.id ?? "", options },
});
const codex = engine("codex", "codex", "Codex", "subscription", [{ id: "gpt-5.6", label: "GPT-5.6" }]);
const grok = engine("grok", "grokAgent", "Grok", "subscription", [{ id: "grok-5", label: "Grok 5" }]);
const cursor = engine("cursor", "cursorAgent", "Cursor", "subscription", [{ id: "auto", label: "Auto" }]);
const openaiKey = engine("openai", "openai-compat", "OpenAI", "api", [{ id: "gpt-5.6", label: "GPT-5.6" }]);
const claudeKey = engine("claudeApi", "claudeAgent", "Claude (API key)", "api", claudeModels);
const local = engine("pi", "piAgent", "pi", "custom", [
  { id: "qwen", label: "Qwen 3", custom: true },
  { id: "mistral", label: "Mistral Small", custom: true },
  { id: "phi", label: "Phi 4", custom: true },
  { id: "llama", label: "Llama 4", custom: true, loaded: true },
  { id: "deepseek", label: "DeepSeek R2", custom: true },
  { id: "gemma", label: "Gemma 4", custom: true, loaded: true },
  { id: "granite", label: "Granite 4", custom: true },
]);
const many = (count: number): Option[] =>
  Array.from({ length: count }, (_, index) => ({ id: `model-${index + 1}`, label: `Model ${index + 1}` }));

function bot(effort?: EffortLevel, instanceId = "claude", model = "claude-opus-5-5"): Bot {
  return {
    id: "scout", threadId: "thread-scout", name: "Scout", title: "", description: "", notifications: true,
    color: "green", unread: false, messages: [],
    modelSelection: { instanceId, model, ...(effort ? { effort } : {}) },
  };
}

function render(forBot: Bot, options: { contained?: boolean } = {}) {
  fixture.values.length = Math.min(fixture.values.length, fixture.own);
  let tree: ReactNode = null;
  function Capture() {
    fixture.index = 0;
    tree = options.contained
      ? ModelPicker({ bot: forBot, contained: true, label: "Default model" })
      : ModelPicker({ bot: forBot, threadId: forBot.threadId });
    fixture.own = fixture.index;
    return tree;
  }
  const html = renderToStaticMarkup(createElement(Capture));
  return { html, nodes: nodes(tree) };
}

function openAccounts(forBot: Bot, options: { contained?: boolean } = {}) {
  const trigger = render(forBot, options).nodes.find((node) => node.props["data-tour"] === "model")!;
  (trigger.props.onClick as () => void)();
  return render(forBot, options);
}

function open(forBot: Bot, options: { contained?: boolean } = {}) {
  const shown = openAccounts(forBot, options);
  const line = shown.nodes.find((node) => node.props["data-model-line"] !== undefined);
  if (!line) return shown;
  (line.props.onClick as () => void)();
  return render(forBot, options);
}

const pane = (rendered: ReturnType<typeof render>) =>
  rendered.nodes.find((node) => node.type === SimpleModelPane) as ReactElement<ComponentProps<typeof SimpleModelPane>> | undefined;
const menu = (html: string) => html.slice(html.indexOf("data-model-picker-content"));
const inside = (rendered: ReturnType<typeof render>) => nodes(SimpleModelPane(pane(rendered)!.props));
const region = (html: string, marker: string, next?: string) =>
  html.slice(html.indexOf(marker), next ? html.indexOf(next) : undefined);
const labels = (rendered: ReturnType<typeof render>) => pane(rendered)!.props.models.map((option) => option.label);
const switcher = (rendered: ReturnType<typeof render>) =>
  rendered.nodes.find((node) => node.type === AccountSwitcher) as ReactElement<ComponentProps<typeof AccountSwitcher>> | undefined;
const usageFor = (id: string, fiveHour: number, weekly: number) => ({
  id, name: id, driver: "claude", plan: "Max", ok: true, error: null, extra: [],
  fiveHour: { available: true, remainingPercent: 100 - fiveHour, usedPercent: fiveHour, resetsAt: new Date(NOW + 80 * 60_000).toISOString() },
  weekly: { available: true, remainingPercent: 100 - weekly, usedPercent: weekly, resetsAt: new Date(NOW + 3 * 24 * 3_600_000).toISOString() },
});
const click = (node: Node | undefined) => (node!.props.onClick as () => void)();
const marked = (rendered: ReturnType<typeof render>, marker: string) =>
  rendered.nodes.find((node) => node.props[marker] !== undefined);
const text = (html: string) => html.replace(/^[^<]*>/, "").replace(/<[^>]*$/, "").replace(/<[^>]*>/g, "");

beforeEach(() => {
  fixture.cloudHome = false;
  fixture.ownerOrAdmin = true;
  fixture.values = [];
  fixture.index = 0;
  fixture.own = 0;
  fixture.instances = [claude()];
  fixture.bots = [];
  fixture.dispatch = vi.fn();
  fixture.refreshModels = vi.fn(() => Promise.resolve());
  fixture.refreshInstances = vi.fn(() => Promise.resolve());
  fixture.planUsage = null;
  fixture.usageEnabled = undefined;
  fixture.battery = undefined;
});

describe("the model picker in Simple mode", () => {
  it("opens on providers, model names and plain effort steps instead of the rail", () => {
    const opened = open(bot("high"));
    const html = menu(opened.html);
    expect(pane(opened)).toBeDefined();
    expect(opened.nodes.some((node) => node.type === ModelEngineRail)).toBe(false);
    expect(html).toContain("Claude");
    expect(html).toContain("Opus 5.5");
    for (const step of ["Low", "Medium", "High", "Max"]) expect(html).toContain(`>${step}</button>`);
    expect(html).not.toContain(">xHigh</button>");
    expect(html).not.toContain("new chats too");
  });

  it("is a narrow popover, and the full picker keeps its own width", () => {
    expect(SIMPLE_POPOVER_WIDTH).toBe(380);
    fixture.instances = [claude(false)];
    const forBot = bot();
    const opened = open(forBot);
    expect(menu(opened.html)).toContain("width:380px");
    pane(opened)!.props.onSetUp();
    expect(menu(render(forBot).html)).toContain("width:420px");
  });

  it("lays providers out in a column, models beside them, and effort along the bottom", () => {
    const html = menu(open(bot("high")).html);
    const providers = html.indexOf("data-simple-providers");
    const models = html.indexOf("data-simple-models");
    const band = html.indexOf("data-simple-effort-band");
    expect(providers).toBeGreaterThan(-1);
    expect(models).toBeGreaterThan(providers);
    expect(band).toBeGreaterThan(models);

    const column = region(html, "data-simple-providers", "data-simple-models");
    expect(column).toContain(">Claude</span>");
    expect(column).not.toContain("Opus 5.5");

    const list = region(html, "data-simple-models", "data-simple-effort-band");
    expect(list).toContain("Opus 5.5");
    expect(list).toContain("Sonnet 5.5");
    expect(list).not.toContain(">High</button>");

    const bottom = region(html, "data-simple-effort-band");
    expect(bottom).toContain(">High</button>");
    expect(bottom).not.toContain("new chats too");
    expect(bottom).toContain("Manage AI accounts");
  });

  it("lists every signed-in account, then saved API keys, and no engine outside the shown list", () => {
    fixture.instances = [claude(), codex, grok, cursor, openaiKey, claudeKey, local];
    const opened = open(bot());
    expect(pane(opened)!.props.providers.map((provider) => provider.label))
      .toEqual(["Claude", "OpenAI", "Grok", "Cursor", "OpenAI", "Claude (API key)"]);
    const column = region(menu(opened.html), "data-simple-providers", "data-simple-models");
    for (const name of ["Claude", "OpenAI", "Grok", "Cursor"]) expect(column).toContain(`>${name}</span>`);
    expect(column).not.toContain(">pi</span>");
    expect(column.match(/data-simple-key/g)).toHaveLength(2);
    expect(column).not.toContain("(API key)");

    const rows = inside(opened).filter((node) => node.props["data-simple-provider"] !== undefined);
    const byId = (id: string) => rows.find((node) => node.props["data-simple-provider"] === id)!;
    const hasKey = (id: string) => nodes(byId(id).props.children).some((node) => node.props["data-simple-key"] !== undefined);
    expect(byId("openai").props["aria-label"]).toBe("OpenAI · API key");
    expect(byId("openai").props.title).toContain("Runs on your API key");
    expect(byId("claudeApi").props["aria-label"]).toBe("Claude · API key");
    expect(hasKey("openai")).toBe(true);
    expect(hasKey("claudeApi")).toBe(true);
    expect(byId("codex").props["aria-label"]).toBeUndefined();
    expect(hasKey("codex")).toBe(false);
  });

  it("puts the key on the provider mark, so the name keeps the row's width", () => {
    fixture.instances = [claude(), openaiKey];
    const row = inside(open(bot())).find((node) => node.props["data-simple-provider"] === "openai")!;
    const [mark, name] = Children.toArray(row.props.children).filter(isValidElement) as Node[];
    const onMark = Children.toArray(mark.props.children).filter(isValidElement) as Node[];
    expect(onMark.map((node) => node.type)).toEqual([InstanceProviderMark, "span"]);
    expect(onMark[1].props["data-simple-key"]).toBeDefined();
    expect(String(onMark[1].props.className)).toContain("absolute");
    expect(name.props.children).toBe("OpenAI");
  });

  it("has no More row: there is nothing past the providers and models", () => {
    fixture.instances = [claude(), codex, grok, cursor, openaiKey, local];
    const opened = open(bot());
    const html = menu(opened.html);
    expect(html).not.toContain("data-simple-model-more");
    expect(html).not.toMatch(/>More</);
    expect(html).not.toContain("All models, API keys, local models");
    expect(pane(opened)!.props).not.toHaveProperty("onMore");
  });

  it("names models without a second line; a blurb is only the row's tooltip", () => {
    const opened = open(bot());
    const blurb = "Smartest. Best for hard, long jobs.";
    expect(menu(opened.html)).not.toContain(`>${blurb}<`);
    expect(inside(opened).some((node) => node.props.children === blurb)).toBe(false);
    const opus = inside(opened).find((node) => node.type === "button" && node.props.title === `Opus 5.5 · ${blurb}`);
    expect(opus).toBeDefined();
    expect(nodes(opus!.props.children).map((node) => node.props.children)).toContain("Opus 5.5");
  });

  it("marks the browsed provider and switches provider from its row", () => {
    const opened = open(bot());
    const rows = inside(opened).filter((node) => node.type === "button" && node.props["aria-pressed"] !== undefined);
    const claudeRow = rows.find((node) => nodes(node.props.children).some((child) => child.props.children === "Claude"))!;
    expect(claudeRow.props["aria-pressed"]).toBe(true);
    const onProvider = vi.fn();
    const own = SimpleModelPane({ ...pane(opened)!.props, onProvider });
    const row = nodes(own).find((node) => node.props["aria-pressed"] === true && nodes(node.props.children).some((child) => child.props.children === "Claude"))!;
    (row.props.onClick as () => void)();
    expect(onProvider).toHaveBeenCalledWith(expect.objectContaining({ instanceId: "claude" }));
  });

  it("opens a long list in place with Show all, and a search box once it is very long", () => {
    fixture.instances = [claude(true, many(15))];
    const forBot = bot(undefined, "claude", "model-1");
    const opened = open(forBot);
    const suggested = labels(opened);
    expect(suggested).toHaveLength(5);
    expect(pane(opened)!.props.showAll!.count).toBe(15);
    expect(pane(opened)!.props.search).toBeUndefined();
    expect(region(menu(opened.html), "data-simple-models", "data-simple-effort-band")).toContain("Show all 15 models");

    click(inside(opened).find((node) => node.props["data-simple-show-all"] !== undefined));
    const all = render(forBot);
    expect(labels(all)).toHaveLength(15);
    expect(labels(all).slice(0, 5)).toEqual(suggested);
    expect(pane(all)!.props.showAll).toMatchObject({ count: 15, open: true });
    expect(menu(all.html)).not.toContain("Show all 15 models");
    expect(menu(all.html)).toContain('aria-expanded="true"');
    expect(menu(all.html)).toContain("Show suggested only");
    const html = region(menu(all.html), "data-simple-models", "data-simple-effort-band");
    expect(html.indexOf("data-simple-model-search")).toBeLessThan(html.indexOf("Model 1<"));
    expect(html).toContain('aria-label="Search models"');

    const search = pane(all)!.props.search as ReactElement<{ onChange: (value: string) => void }>;
    search.props.onChange("model 1");
    expect(labels(render(forBot))).toEqual(["Model 1", "Model 10", "Model 11", "Model 12", "Model 13", "Model 14", "Model 15"]);
    search.props.onChange("zzz");
    const none = render(forBot);
    expect(labels(none)).toEqual([]);
    expect(menu(none.html)).toContain("Nothing matches “zzz”");
  });

  it("folds an opened list back from the same button", () => {
    fixture.instances = [claude(true, many(15))];
    const forBot = bot(undefined, "claude", "model-1");
    pane(open(forBot))!.props.showAll!.onToggle();
    const search = pane(render(forBot))!.props.search as ReactElement<{ onChange: (value: string) => void }>;
    search.props.onChange("model 1");
    expect(pane(render(forBot))!.props.showAll).toBeNull();
    search.props.onChange("");
    const opened = pane(render(forBot))!;
    expect(opened.props.showAll).toMatchObject({ open: true });

    opened.props.showAll!.onToggle();
    const folded = render(forBot);
    expect(labels(folded)).toHaveLength(5);
    expect(pane(folded)!.props.showAll).toMatchObject({ count: 15, open: false });
    expect(pane(folded)!.props.search).toBeUndefined();
    expect(menu(folded.html)).toContain('aria-expanded="false"');
    pane(folded)!.props.showAll!.onToggle();
    expect(labels(render(forBot))).toHaveLength(15);
  });

  it("opens a shorter list in place without a search box", () => {
    fixture.instances = [claude(true, many(8))];
    const forBot = bot(undefined, "claude", "model-1");
    click(inside(open(forBot)).find((node) => node.props["data-simple-show-all"] !== undefined));
    const all = render(forBot);
    expect(labels(all)).toHaveLength(8);
    expect(pane(all)!.props.search).toBeUndefined();
    expect(menu(all.html)).not.toContain("data-simple-model-search");
  });

  it("lists the dog's own local engine's models the same way, loaded ones first", () => {
    fixture.instances = [claude(), local];
    const forBot = bot(undefined, "pi", "llama");
    pane(open(forBot))!.props.onProvider(local);
    const browsed = render(forBot);
    expect(pane(browsed)!.props.needsSetup).toBeNull();
    expect(labels(browsed)).toEqual(["Llama 4", "Gemma 4", "Qwen 3", "Mistral Small", "Phi 4"]);
    expect(pane(browsed)!.props.showAll!.count).toBe(7);
    pane(browsed)!.props.showAll!.onToggle();
    expect(labels(render(forBot))).toEqual(["Llama 4", "Gemma 4", "Qwen 3", "Mistral Small", "Phi 4", "DeepSeek R2", "Granite 4"]);
    pane(render(forBot))!.props.onPick("granite");
    expect(fixture.dispatch).toHaveBeenLastCalledWith(expect.objectContaining({
      type: "setModel", selection: expect.objectContaining({ instanceId: "pi", model: "granite" }),
    }));
  });

  it("keeps a provider's local models reachable after its own", () => {
    const own = many(6);
    const onThisMac: Option[] = [{ id: "ollama::qwen3", label: "qwen3 (Ollama)", custom: true }, { id: "ollama::llama4", label: "llama4 (Ollama)", custom: true, loaded: true }];
    fixture.instances = [claude(true, [...own, ...onThisMac])];
    const forBot = bot(undefined, "claude", "model-1");
    const opened = open(forBot);
    expect(labels(opened)).toEqual(["Model 1", "Model 2", "Model 3", "Model 4", "Model 5"]);
    pane(opened)!.props.showAll!.onToggle();
    expect(labels(render(forBot))).toEqual([...own.map((option) => option.label), "llama4 (Ollama)", "qwen3 (Ollama)"]);
  });

  it("lists only local models on a signed-out engine whose bot runs one", () => {
    fixture.instances = [claude(false, [...claudeModels, { id: "ollama::qwen3", label: "qwen3 (Ollama)", custom: true }])];
    const opened = open(bot(undefined, "claude", "ollama::qwen3"));
    expect(pane(opened)!.props.needsSetup).toBeNull();
    expect(labels(opened)).toEqual(["qwen3 (Ollama)"]);
  });

  it("keeps a signed-out engine's local list when its row is clicked again, with a way to sign in", async () => {
    const signedOut = claude(false, [...claudeModels, { id: "ollama::qwen3", label: "qwen3 (Ollama)", custom: true }]);
    fixture.instances = [signedOut, grok];
    const forBot = bot(undefined, "claude", "ollama::qwen3");
    const opened = open(forBot);
    expect(pane(opened)!.props.signIn).toEqual({ name: "Claude" });

    pane(opened)!.props.onProvider(signedOut);
    const again = render(forBot);
    expect(pane(again)!.props.needsSetup).toBeNull();
    expect(labels(again)).toEqual(["qwen3 (Ollama)"]);
    pane(again)!.props.onProvider(grok);
    pane(render(forBot))!.props.onProvider(signedOut);
    const back = render(forBot);
    expect(pane(back)!.props.needsSetup).toBeNull();
    expect(labels(back)).toEqual(["qwen3 (Ollama)"]);

    const list = region(menu(back.html), "data-simple-models", "data-simple-effort-band");
    expect(list).toContain("Sign in for Claude&#x27;s own models");
    const { subscribeAddAccount } = await import("@/lib/add-account-request");
    const asked: unknown[] = [];
    const stop = subscribeAddAccount((request) => asked.push(request));
    click(inside(back).find((node) => node.props["data-simple-sign-in"] !== undefined));
    stop();
    expect(asked).toEqual([{ instanceId: "claude" }]);
  });

  it("signs in to the dog's own signed-out Grok or Cursor from the picker", async () => {
    const { subscribeAddAccount } = await import("@/lib/add-account-request");
    for (const account of [grok, cursor]) {
      fixture.values = [];
      const signedOut: InstanceInfo = { ...account, snapshot: { ...account.snapshot, authenticated: false }, authentication: { method: "device-code", signOut: true } };
      fixture.instances = [claude(), signedOut];
      const opened = open(bot(undefined, signedOut.instanceId, signedOut.models.default));
      expect(pane(opened)!.props.needsSetup).toEqual({ name: signedOut.displayName, signIn: true });
      const asked: unknown[] = [];
      const stop = subscribeAddAccount((request) => asked.push(request));
      click(inside(opened).find((node) => node.props["data-simple-set-up"] !== undefined));
      stop();
      expect(asked).toEqual([{ instanceId: signedOut.instanceId }]);
    }
  });

  it("offers no sign-in row on a signed-in engine", () => {
    expect(pane(open(bot()))!.props.signIn).toBeNull();
    expect(menu(open(bot()).html)).not.toContain("data-simple-sign-in");
  });

  it("spans the effort steps across the whole bottom band, with no question above them", () => {
    const opened = open(bot("high"));
    const tree = inside(opened);
    const band = tree.find((node) => node.props["data-simple-effort-band"] !== undefined)!;
    const steps = Children.toArray(band.props.children).filter(isValidElement) as Node[];
    const effort = steps.find((node) => node.props["data-simple-effort"] !== undefined)!;
    expect(effort).toBeDefined();
    expect(String(effort.props.className)).toContain("w-full");
    expect(effort.props.role).toBe("group");
    expect(effort.props["aria-label"]).toBe("Reasoning effort");
    const html = menu(opened.html);
    expect(html).not.toContain("How hard should");
    expect(region(html, "data-simple-effort-band")).toContain('aria-label="Reasoning effort"');
  });

  it("names the effort the provider's way on the header chip", () => {
    expect(render(bot("high")).html).toContain("· High");
    expect(render(bot("xhigh")).html).toContain("· xHigh");
  });

  it("makes every pick the bot's default too, so new threads start on it, with no checkbox", () => {
    const forBot = bot();
    const opened = open(forBot);
    expect(menu(opened.html)).not.toContain("new chats too");
    expect(opened.html).not.toContain('type="checkbox"');
    pane(opened)!.props.onPick("claude-sonnet-5-5");
    expect(fixture.dispatch).toHaveBeenLastCalledWith(expect.objectContaining({
      type: "setModel", botId: "scout", threadId: "thread-scout", updateBotDefault: true,
      selection: expect.objectContaining({ instanceId: "claude", model: "claude-sonnet-5-5" }),
    }));
  });

  it("takes a pick while the dog works and says it applies from the next reply", () => {
    const opened = open({ ...bot(), busy: true });
    expect(menu(opened.html)).toContain("Changes apply from the next reply");
    pane(opened)!.props.onPick("claude-sonnet-5-5");
    expect(fixture.dispatch).toHaveBeenLastCalledWith(expect.objectContaining({
      type: "setModel", selection: expect.objectContaining({ instanceId: "claude", model: "claude-sonnet-5-5" }),
    }));
    expect(menu(open(bot()).html)).not.toContain("Changes apply from the next reply");
  });

  it.each([false, null])("keeps a Cloud guest's model and effort changes thread-only while owner status is %s", (ownerOrAdmin) => {
    fixture.cloudHome = true;
    fixture.ownerOrAdmin = ownerOrAdmin;
    const opened = open(bot());
    pane(opened)!.props.onPick("claude-sonnet-5-5");
    expect(fixture.dispatch).toHaveBeenLastCalledWith(expect.objectContaining({
      type: "setModel", threadId: "thread-scout", updateBotDefault: false,
      selection: expect.objectContaining({ model: "claude-sonnet-5-5" }),
    }));
    pane(opened)!.props.effort!.onPick("high");
    expect(fixture.dispatch).toHaveBeenLastCalledWith({
      type: "setModel", botId: "scout", threadId: "thread-scout",
      selection: { instanceId: "claude", model: "claude-opus-5-5", effort: "high" },
    });
  });

  it("still updates defaults for the Cloud owner", () => {
    fixture.cloudHome = true;
    const opened = open(bot());
    pane(opened)!.props.onPick("claude-sonnet-5-5");
    expect(fixture.dispatch).toHaveBeenLastCalledWith(expect.objectContaining({ updateBotDefault: true }));
    pane(opened)!.props.effort!.onPick("high");
    expect(fixture.dispatch).toHaveBeenLastCalledWith(expect.objectContaining({ updateBotDefault: true }));
  });

  it("keeps a Cloud guest's choice to their own conversation after the full picker", () => {
    fixture.cloudHome = true;
    fixture.ownerOrAdmin = false;
    const forBot = bot();
    pane(open(forBot))!.props.onSetUp();
    const full = render(forBot);
    click(full.nodes.find((node) => node.props["data-tour"] === "model"));
    pane(open(forBot))!.props.onPick("claude-sonnet-5-5");
    expect(fixture.dispatch).toHaveBeenLastCalledWith(expect.objectContaining({ updateBotDefault: false }));
  });

  it.each([false, null, true])("uses the Cloud owner's actual authority for named-variant defaults (%s)", (ownerOrAdmin) => {
    fixture.cloudHome = true;
    fixture.ownerOrAdmin = ownerOrAdmin;
    const variants = [{ id: "default", label: "Default" }, { id: "high", label: "High" }];
    fixture.instances = [{ ...claude(true, [{ id: "claude-opus-5-5", label: "Opus 5.5", variants }]), capabilities: { modelVariants: true } }];
    const row = pane(open(bot()))!.props.variantsRow as ReactElement<ComponentProps<typeof ModelVariantRow>>;
    const select = nodes(ModelVariantRow(row.props)).find((node) => node.type === "select")!;
    (select.props.onChange as (event: unknown) => void)({ target: { value: "1" } });
    expect(fixture.dispatch).toHaveBeenLastCalledWith({
      type: "setModel", botId: "scout", threadId: "thread-scout",
      ...(ownerOrAdmin === true ? { updateBotDefault: true } : {}),
      selection: { instanceId: "claude", model: "claude-opus-5-5", variant: "high" },
    });
  });

  it("offers no thread scope choice in the full picker", () => {
    const forBot = bot();
    pane(open(forBot))!.props.onSetUp();
    const full = render(forBot);
    expect(pane(full)).toBeUndefined();
    expect(full.html).not.toContain("Only this thread");
    expect(full.html).not.toContain("Thread + dog default");
  });

  it("shows the Simple pane inline for the bot panel's Default model and edits the bot's default", () => {
    const forBot = bot();
    const opened = open(forBot, { contained: true });
    const simple = pane(opened)!;
    expect(simple).toBeDefined();
    expect(opened.html).toContain("Default model");
    const content = opened.nodes.find((node) => node.props["data-model-picker-content"] !== undefined)!;
    expect(String(content.props.className)).toContain("relative");
    expect(String(content.props.className)).not.toContain("absolute");
    simple.props.onPick("claude-haiku-4-5-20251001");
    expect(fixture.dispatch).toHaveBeenLastCalledWith(expect.objectContaining({
      type: "setModel", botId: "scout", threadId: "thread-scout", updateBotDefault: true,
      selection: expect.objectContaining({ model: "claude-haiku-4-5-20251001" }),
    }));
    simple.props.effort!.onPick("max");
    expect(fixture.dispatch).toHaveBeenLastCalledWith({
      type: "setModel", botId: "scout", threadId: undefined,
      selection: expect.objectContaining({ effort: "max" }),
    });
  });

  it("writes the real effort level behind a friendly step", () => {
    pane(open(bot()))!.props.effort!.onPick("high");
    expect(fixture.dispatch).toHaveBeenLastCalledWith({
      type: "setModel", botId: "scout", threadId: "thread-scout", updateBotDefault: true,
      selection: { instanceId: "claude", model: "claude-opus-5-5", effort: "high" },
    });
  });

  it("keeps an unusual level the bot already uses visible", () => {
    expect(pane(open(bot("xhigh")))!.props.effort!.levels).toContain("xhigh");
  });

  it("opens Claude's sign-in right where you are, before sign-in, with one button", async () => {
    const { subscribeAddAccount } = await import("@/lib/add-account-request");
    fixture.instances = [claude(false)];
    const opened = open(bot());
    const simple = pane(opened)!;
    expect(simple.props.needsSetup).toEqual({ name: "Claude", signIn: true });
    const html = menu(opened.html);
    const list = region(html, "data-simple-models", "data-simple-effort-band");
    expect(list).not.toContain("needs to be set up");
    expect(list).toContain(">Sign in to Claude</button>");
    const asked: unknown[] = [];
    const stop = subscribeAddAccount((request) => asked.push(request));
    click(inside(opened).find((node) => node.props["data-simple-set-up"] !== undefined));
    stop();
    expect(fixture.dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: "toggleAppSettings" }));
    expect(asked).toEqual([{ instanceId: "claude" }]);
    expect(list).not.toContain("Opus 5.5");
    expect(region(html, "data-simple-providers", "data-simple-models")).toContain(">Claude</span>");
  });

  it("opens the full picker in the same popover from Set up", () => {
    fixture.instances = [claude(false)];
    const forBot = bot();
    pane(open(forBot))!.props.onSetUp();
    const full = render(forBot);
    expect(pane(full)).toBeUndefined();
    expect(full.nodes.some((node) => node.type === ModelEngineRail)).toBe(true);
  });

  it("starts over in the Simple view the next time it opens", () => {
    fixture.instances = [claude(false)];
    const forBot = bot();
    pane(open(forBot))!.props.onSetUp();
    const trigger = render(forBot).nodes.find((node) => node.props["data-tour"] === "model")!;
    (trigger.props.onClick as () => void)();
    expect(pane(open(forBot))).toBeDefined();
  });

  it("says so when the browsed provider has no models to list", () => {
    const html = renderToStaticMarkup(createElement(SimpleModelPane, { ...pane(open(bot()))!.props, models: [] }));
    const list = region(html, "data-simple-models", "data-simple-effort-band");
    expect(list).toContain("No models to show here yet.");
    expect(list).not.toContain("More");
  });

  it("says so when there is no provider at all", () => {
    fixture.instances = [];
    const html = menu(open(bot()).html);
    expect(region(html, "data-simple-models", "data-simple-effort-band")).toContain("No model providers are available.");
  });

  it("asks a provider with nothing to list to check again", async () => {
    const plan: InstanceInfo = {
      ...engine("chatgpt", "codex", "ChatGPT plan", "subscription", []),
      snapshot: { state: "available", version: "1.0.0", authenticated: true, chatgptPlan: true },
    };
    fixture.instances = [plan];
    const opened = open(bot(undefined, "chatgpt", "gpt-5.6"));
    const list = region(menu(opened.html), "data-simple-models", "data-simple-effort-band");
    expect(list).toContain("No models to show here yet.");
    expect(list).toContain(">Check again</button>");
    click(inside(opened).find((node) => node.props["data-simple-refresh"] !== undefined));
    await vi.waitFor(() => expect(fixture.refreshModels).toHaveBeenCalledWith("chatgpt"));
    expect(fixture.refreshInstances).toHaveBeenCalled();
  });

  it("says Choose model on the chip and on the model line while a dog has no model yet", () => {
    const work: InstanceInfo = { ...claude(true, [{ id: "claude-sonnet-5-5", label: "Sonnet 5.5" }]), instanceId: "claude-work", displayName: "Work" };
    fixture.instances = [claude(), work];
    const none = bot(undefined, "", "");
    expect(text(render(none).html)).toBe("Choose model");
    const html = menu(openAccounts(none).html);
    expect(text(region(html, "data-model-line", "data-model-manage"))).toContain("Choose model");
  });

  it("opens on the accounts with their usage, and switches account in one tap", () => {
    const work: InstanceInfo = { ...claude(true, [{ id: "claude-sonnet-5-5", label: "Sonnet 5.5" }]), instanceId: "claude-work", displayName: "Work" };
    fixture.instances = [claude(), work];
    fixture.planUsage = { fetchedAt: new Date(NOW).toISOString(), providers: [usageFor("claude", 62, 40), usageFor("claude-work", 10, 95)] };
    const forBot = bot();
    const opened = openAccounts(forBot);
    expect(pane(opened)).toBeUndefined();
    expect(switcher(opened)!.props.accounts.map((account) => account.instanceId)).toEqual(["claude", "claude-work"]);
    expect(switcher(opened)!.props.currentId).toBe("claude");
    const html = menu(opened.html);
    const list = text(region(html, "data-account-switcher", "data-model-line"));
    expect(list).toContain("38% left");
    expect(list).toContain("5% left");
    expect(list).not.toContain("resets in");
    expect(html).not.toContain("data-simple-providers");
    expect(html).not.toContain("data-simple-account");
    expect(text(region(html, "data-model-line", "data-model-manage"))).toContain("Opus 5.5");

    switcher(opened)!.props.onPick(work);
    expect(fixture.dispatch).toHaveBeenLastCalledWith(expect.objectContaining({
      type: "setModel", selection: expect.objectContaining({ instanceId: "claude-work", model: "claude-sonnet-5-5", accountByHand: true }),
    }));
    const switched = render(forBot);
    expect(switched.html).toContain("data-model-picker-content");
    expect(switcher(switched)).toBeDefined();
    click(marked(switched, "data-model-line"));
    const models = render(forBot);
    expect(labels(models)).toEqual(["Sonnet 5.5"]);
    expect(pane(models)!.props.providers.map((provider) => provider.label)).toEqual(["Claude"]);
    expect(pane(models)!.props.providers[0].selected).toBe(true);
  });

  it("puts the model on one line under the accounts, with a way back from the models", () => {
    fixture.instances = [claude(), { ...claude(), instanceId: "claude-work", displayName: "Work" }];
    const forBot = bot("high");
    const accounts = openAccounts(forBot);
    const line = text(region(menu(accounts.html), "data-model-line", "data-model-manage"));
    expect(line).toContain("Model");
    expect(line).toContain("Opus 5.5 · High");
    expect(marked(accounts, "data-model-line")!.props.autoFocus).toBe(false);
    expect(marked(accounts, "data-model-back")).toBeUndefined();

    click(marked(accounts, "data-model-line"));
    const models = render(forBot);
    expect(switcher(models)).toBeUndefined();
    expect(pane(models)).toBeDefined();
    expect(text(region(menu(models.html), "data-model-back", "data-simple-providers"))).toBe("Accounts");

    click(marked(models, "data-model-back"));
    const back = render(forBot);
    expect(switcher(back)).toBeDefined();
    expect(marked(back, "data-model-line")!.props.autoFocus).toBe(true);

    click(marked(back, "data-tour"));
    expect(render(forBot).html).not.toContain("data-model-picker-content");
    const again = openAccounts(forBot);
    expect(switcher(again)).toBeDefined();
    expect(marked(again, "data-model-line")!.props.autoFocus).toBe(false);
  });

  it("opens AI accounts from the accounts page and closes itself", () => {
    fixture.instances = [claude(), { ...claude(), instanceId: "claude-work", displayName: "Work" }];
    const forBot = bot();
    const accounts = openAccounts(forBot);
    expect(text(region(menu(accounts.html), "data-model-manage"))).toContain("Manage AI accounts");
    click(marked(accounts, "data-model-manage"));
    expect(fixture.dispatch).toHaveBeenLastCalledWith({ type: "toggleAppSettings", open: true, section: "general" });
    expect(render(forBot).html).not.toContain("data-model-picker-content");
  });

  it("does not mark a model change on the same account as picking the account", () => {
    pane(open(bot()))!.props.onPick("claude-sonnet-5-5");
    expect(fixture.dispatch).toHaveBeenLastCalledWith(expect.objectContaining({ selection: expect.objectContaining({ model: "claude-sonnet-5-5" }) }));
    expect(fixture.dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ selection: expect.objectContaining({ accountByHand: true }) }));
  });

  it("keeps the model when the new account offers it, and only browses the account already in use", () => {
    const work: InstanceInfo = { ...claude(), instanceId: "claude-work", displayName: "Work" };
    fixture.instances = [claude(), work];
    const forBot = bot("high", "claude", "claude-sonnet-5-5");
    const opened = openAccounts(forBot);
    switcher(opened)!.props.onPick(claude());
    expect(fixture.dispatch).not.toHaveBeenCalled();
    switcher(opened)!.props.onPick(work);
    expect(fixture.dispatch).toHaveBeenLastCalledWith(expect.objectContaining({
      type: "setModel", selection: expect.objectContaining({ instanceId: "claude-work", model: "claude-sonnet-5-5" }),
    }));
  });

  it("opens a single account straight on its models, with its usage on the chip", () => {
    fixture.instances = [claude(), grok];
    fixture.planUsage = { fetchedAt: new Date(NOW).toISOString(), providers: [usageFor("claude", 30, 20)] };
    const opened = openAccounts(bot());
    expect(switcher(opened)).toBeUndefined();
    expect(pane(opened)).toBeDefined();
    expect(marked(opened, "data-model-back")).toBeUndefined();
    expect(fixture.usageEnabled).toBe(true);
    expect(opened.html).toContain('data-usage-ring="70"');
  });

  it("does not count a signed-out second account, so it still opens on the models", () => {
    fixture.instances = [claude(), { ...claude(false), instanceId: "claude-old", displayName: "Old" }];
    const opened = openAccounts(bot());
    expect(switcher(opened)).toBeUndefined();
    expect(pane(opened)).toBeDefined();
  });

  it("asks for no usage without an account, and keeps a Cloud guest's numbers private", () => {
    fixture.instances = [grok, local];
    const away = open(bot(undefined, "grok", "grok-5"));
    expect(switcher(away)).toBeUndefined();
    expect(fixture.usageEnabled).toBe(false);

    fixture.cloudHome = true;
    fixture.ownerOrAdmin = false;
    fixture.instances = [claude()];
    expect(switcher(open(bot()))).toBeUndefined();
    expect(fixture.usageEnabled).toBe(false);
    fixture.instances = [claude(), { ...claude(), instanceId: "claude-work", displayName: "Work" }];
    expect(switcher(openAccounts(bot()))!.props.accounts).toHaveLength(2);
    expect(fixture.usageEnabled).toBe(false);
  });

  it("reaches Codex and the ChatGPT plan from the one OpenAI row and the account list", () => {
    const plan: InstanceInfo = {
      ...engine("chatgpt", "codex", "ChatGPT plan", "subscription", [{ id: "gpt-5.6-plan", label: "GPT-5.6 (plan)" }]),
      snapshot: { state: "available", version: "1.0.0", authenticated: true, chatgptPlan: true },
    };
    fixture.instances = [claude(), codex, plan];
    const forBot = bot();
    const opened = open(forBot);
    const openai = pane(opened)!.props.providers.filter((provider) => provider.label === "OpenAI");
    expect(openai).toHaveLength(1);
    pane(opened)!.props.onProvider(openai[0].target);
    const browsed = render(forBot);
    expect(labels(browsed)).toEqual(["GPT-5.6"]);

    click(marked(browsed, "data-model-back"));
    const accounts = render(forBot);
    expect(switcher(accounts)!.props.accounts.map((instance) => instance.displayName)).toEqual(["Claude", "Codex", "ChatGPT plan"]);
    switcher(accounts)!.props.onPick(plan);
    expect(fixture.dispatch).toHaveBeenLastCalledWith(expect.objectContaining({
      type: "setModel", selection: expect.objectContaining({ instanceId: "chatgpt", model: "gpt-5.6-plan" }),
    }));
    click(marked(render(forBot), "data-model-line"));
    expect(labels(render(forBot))).toEqual(["GPT-5.6 (plan)"]);
  });

  it("opens a sign-in family on an account that is ready, not on a signed-out first one", () => {
    const signedOutCodex: InstanceInfo = { ...codex, snapshot: { ...codex.snapshot, authenticated: false } };
    const plan: InstanceInfo = {
      ...engine("chatgpt", "codex", "ChatGPT plan", "subscription", [{ id: "gpt-5.6-plan", label: "GPT-5.6 (plan)" }]),
      snapshot: { state: "available", version: "1.0.0", authenticated: true, chatgptPlan: true },
    };
    fixture.instances = [claude(), signedOutCodex, plan];
    const forBot = bot();
    const opened = open(forBot);
    const openai = pane(opened)!.props.providers.find((provider) => provider.label === "OpenAI")!;
    expect(openai.target.instanceId).toBe("chatgpt");
    pane(opened)!.props.onProvider(openai.target);
    const browsed = render(forBot);
    expect(pane(browsed)!.props.needsSetup).toBeNull();
    expect(labels(browsed)).toEqual(["GPT-5.6 (plan)"]);

    click(marked(browsed, "data-model-back"));
    const accounts = render(forBot);
    const list = text(region(menu(accounts.html), "data-account-switcher", "data-model-line"));
    expect(list).toContain("Claude");
    expect(list).toContain("ChatGPT plan");
    expect(list).not.toContain("Codex");
    expect(list).not.toContain("Not signed in");
    expect(switcher(accounts)!.props.accounts.map((account) => account.instanceId)).not.toContain("codex");
    expect(fixture.dispatch).not.toHaveBeenCalled();
  });

  it("rings the chip with what the binding limit has left, refills it while the account rests, and adds every window to its tooltip", () => {
    fixture.instances = [claude(), grok];
    fixture.planUsage = { fetchedAt: new Date(NOW).toISOString(), providers: [usageFor("claude", 80, 30)] };
    const closed = render(bot());
    const trigger = closed.nodes.find((node) => node.props["data-tour"] === "model")!;
    const ring = closed.nodes.find((node) => node.type === UsageRing)!;
    expect(ring.props).toEqual(expect.objectContaining({ level: 20, tone: "warning" }));
    expect(closed.html).toContain('data-usage-ring="20"');
    expect(String(trigger.props.title).split("\n")).toEqual([
      "Claude · Opus 5.5",
      "5-hour · 20% left · resets in 1h 20m",
      "Weekly · 70% left · resets in 3d",
    ]);

    fixture.battery = { enabled: true, order: {}, resting: { claude: { since: new Date(NOW - 3_600_000).toISOString(), until: new Date(NOW + 3_600_000).toISOString() } } };
    const resting = render(bot());
    expect(resting.nodes.find((node) => node.type === UsageRing)!.props).toEqual(expect.objectContaining({ level: 50, tone: "accent", charging: true }));
    expect(String(resting.nodes.find((node) => node.props["data-tour"] === "model")!.props.title)).toMatch(/\nBack at [^\n]+ · in 1h$/);

    expect(render(bot(undefined, "grok", "grok-5")).html).not.toContain("data-usage-ring");
    fixture.battery = undefined;
    fixture.planUsage = null;
    expect(render(bot()).html).not.toContain("data-usage-ring");
  });

  it("rests the chip's account for the dog's model when only that model waits, and not for a dog on another model", () => {
    fixture.instances = [claude(), grok];
    fixture.planUsage = { fetchedAt: new Date(NOW).toISOString(), providers: [usageFor("claude", 80, 30)] };
    fixture.battery = { enabled: true, order: {}, resting: {}, modelResting: { claude: [{
      model: "Opus", label: "Opus weekly limit", kind: "opus", since: new Date(NOW - 3_600_000).toISOString(), until: new Date(NOW + 3_600_000).toISOString(),
    }] } };
    const waiting = render(bot());
    expect(waiting.nodes.find((node) => node.type === UsageRing)!.props).toEqual(expect.objectContaining({ level: 50, tone: "accent", charging: true }));
    expect(String(waiting.nodes.find((node) => node.props["data-tour"] === "model")!.props.title)).toMatch(/\nBack at [^\n]+ · in 1h$/);
    const other = render(bot(undefined, "claude", "claude-sonnet-5-5"));
    expect(other.nodes.find((node) => node.type === UsageRing)!.props).toEqual(expect.objectContaining({ level: 20, tone: "warning" }));
    expect(String(other.nodes.find((node) => node.props["data-tour"] === "model")!.props.title)).not.toContain("Back at");
    fixture.battery = undefined;
    fixture.planUsage = null;
  });

  it("dims a provider its organisation blocks and says why, with no setup to offer", () => {
    const blocked: InstanceInfo = { ...openaiKey, policy: { organizationName: "Acme", reason: "Acme allows only company models." } };
    fixture.instances = [claude(), blocked];
    const forBot = bot();
    const opened = open(forBot);
    const rows = inside(opened).filter((node) => node.props["data-simple-provider"] !== undefined);
    const row = rows.find((node) => node.props["data-simple-provider"] === "openai")!;
    expect(row.props["aria-label"]).toBe("OpenAI · API key · Managed by Acme");
    expect(row.props.title).toBe("OpenAI · Managed by Acme");
    expect(String(row.props.className)).toContain("opacity-40");
    expect(String(rows.find((node) => node.props["data-simple-provider"] === "claude")!.props.className)).not.toContain("opacity-40");

    pane(opened)!.props.onProvider(blocked);
    const list = region(menu(render(forBot).html), "data-simple-models", "data-simple-effort-band");
    expect(list).toContain("Managed by Acme");
    expect(list).toContain("Dogs cannot use this model provider while this computer is connected to Acme.");
    expect(list).not.toContain("needs to be set up");
    expect(list).not.toContain("data-simple-set-up");
    expect(fixture.refreshModels).not.toHaveBeenCalled();
  });

  it("tells same-named models apart by their route, even with a twin behind Show all", () => {
    fixture.instances = [engine("pi", "piAgent", "pi", "custom", [
      { id: "anthropic/claude-sonnet-4-5", label: "Claude Sonnet 4.5", custom: true, provider: "anthropic" },
      { id: "openai/gpt-5.6", label: "GPT-5.6", custom: true, provider: "openai" },
      { id: "openai/gpt-5.6-mini", label: "GPT-5.6 mini", custom: true, provider: "openai" },
      { id: "google/gemini-3", label: "Gemini 3", custom: true, provider: "google" },
      { id: "xai/grok-5", label: "Grok 5", custom: true, provider: "xai" },
      { id: "amazon-bedrock/claude-sonnet-4-5", label: "Claude Sonnet 4.5", custom: true, provider: "amazon-bedrock" },
    ])];
    const forBot = bot(undefined, "pi", "openai/gpt-5.6");
    const row = (rendered: ReturnType<typeof render>, name: string) =>
      inside(rendered).find((node) => node.type === "button" && node.props["aria-label"] === name)!;
    const route = (node: Node) => nodes(node.props.children).find((child) => child.props["data-simple-route"] !== undefined)?.props.children;

    const opened = open(forBot);
    expect(labels(opened)).not.toContain("amazon-bedrock");
    expect(route(row(opened, "Claude Sonnet 4.5 · anthropic"))).toBe("anthropic");
    expect(route(row(opened, "GPT-5.6 · openai"))).toBeUndefined();
    expect(row(opened, "GPT-5.6 · openai").props.title).toContain("openai");

    pane(opened)!.props.showAll!.onToggle();
    const all = render(forBot);
    expect(route(row(all, "Claude Sonnet 4.5 · amazon-bedrock"))).toBe("amazon-bedrock");
    expect(row(all, "Claude Sonnet 4.5 · amazon-bedrock").props.title).toContain("amazon-bedrock");
  });

  it("looks for local models again when it browses to a provider that runs them or opens its whole list", () => {
    const codexMany = engine("codex", "codex", "Codex", "subscription", many(8));
    fixture.instances = [claude(true, many(8)), codexMany, grok, local];
    const forBot = bot(undefined, "claude", "model-1");
    const opened = open(forBot);
    expect(fixture.refreshModels).not.toHaveBeenCalled();
    pane(opened)!.props.showAll!.onToggle();
    expect(fixture.refreshModels).toHaveBeenLastCalledWith("claude");

    pane(render(forBot))!.props.onProvider(grok);
    pane(render(forBot))!.props.onProvider(codexMany);
    pane(render(forBot))!.props.showAll!.onToggle();
    expect(fixture.refreshModels).toHaveBeenCalledTimes(1);

    pane(render(forBot))!.props.onProvider(local);
    expect(fixture.refreshModels).toHaveBeenLastCalledWith("pi");
    expect(fixture.refreshModels).toHaveBeenCalledTimes(2);
  });

  it("opens AI accounts from the bottom band", () => {
    const opened = open(bot());
    const manage = inside(opened).find((node) => node.props["data-simple-manage"] !== undefined)!;
    (manage.props.onClick as () => void)();
    expect(fixture.dispatch).toHaveBeenLastCalledWith({ type: "toggleAppSettings", open: true, section: "general" });
  });

  it("puts a full-width named-variants control in the band in place of the effort steps", () => {
    const variants = [{ id: "default", label: "Default" }, { id: "high", label: "High" }];
    fixture.instances = [{ ...claude(true, [{ id: "claude-opus-5-5", label: "Opus 5.5", variants }]), capabilities: { modelVariants: true } }];
    const opened = open(bot());
    const row = pane(opened)!.props.variantsRow as ReactElement<ComponentProps<typeof ModelVariantRow>>;
    expect(row.type).toBe(ModelVariantRow);
    expect(row.props).toMatchObject({ compact: true, wide: true });
    const bottom = region(menu(opened.html), "data-simple-effort-band");
    const select = bottom.slice(bottom.indexOf("<select"), bottom.indexOf(">", bottom.indexOf("<select")));
    expect(select).toContain('aria-label="Reasoning variant"');
    expect(select).toContain("flex-1");
    expect(select).not.toContain("max-w-[65%]");
    expect(bottom.indexOf(">Reasoning</span>")).toBeGreaterThan(-1);
    expect(bottom.indexOf(">Reasoning</span>")).toBeLessThan(bottom.indexOf("<select"));
    expect(bottom).not.toContain(">Low</button>");
    expect(bottom).not.toContain("How hard should");
  });
});

describe("a dog's picker in its one conversation", () => {
  const opus = { instanceId: "claude", model: "claude-opus-5-5" };
  const haiku = { instanceId: "claude", model: "claude-haiku-4-5-20251001" };
  function scout(threadModel: typeof opus | null) {
    const profile: Bot = { ...bot(), tasks: [
      { threadId: "thread-scout", title: "This one", createdAt: 1, modelSelection: threadModel ?? opus, followsBotModel: threadModel === null },
    ] };
    fixture.bots = [profile];
    return { ...profile, modelSelection: threadModel ?? opus };
  }

  it("offers no follow-the-dog row or dog's-model tag, even for an old conversation with its own model", () => {
    for (const forBot of [scout(haiku), scout(null)]) {
      const opened = open(forBot);
      expect(menu(opened.html)).not.toContain("data-follow-bot-model");
      expect(menu(opened.html)).not.toContain("data-bot-model");
      expect(menu(opened.html)).not.toContain("Use Scout&#x27;s model");
      expect(menu(opened.html)).not.toContain("(dog&#x27;s model)");
      const title = render(forBot).nodes.find((node) => node.props["data-tour"] === "model")!.props.title as string;
      expect(title).not.toContain("Uses Scout's model");
      expect(title).not.toContain("own model");
    }
  });

  it("changes the dog's model when a model is picked", () => {
    const forBot = scout(null);
    pane(open(forBot))!.props.onPick("claude-sonnet-5-5");
    expect(fixture.dispatch).toHaveBeenLastCalledWith(expect.objectContaining({ type: "setModel", updateBotDefault: true }));
    const closed = render(forBot).html;
    expect(closed).not.toContain("data-thread-models-notice");
    expect(closed).not.toContain("own model.");
  });
});

describe("the message field's one AI menu", () => {
  const work = (authenticated = true): InstanceInfo => ({ ...claude(authenticated), instanceId: "claude-work", displayName: "Work Plan" });
  function renderPart(forBot: Bot) {
    fixture.values.length = Math.min(fixture.values.length, fixture.own);
    let tree: ReactNode = null;
    function Capture() {
      fixture.index = 0;
      tree = ModelPicker({ bot: forBot, threadId: forBot.threadId, part: "chat" });
      fixture.own = fixture.index;
      return tree;
    }
    const html = renderToStaticMarkup(createElement(Capture));
    return { html, nodes: nodes(tree) };
  }
  const openPart = (forBot: Bot) => {
    click(renderPart(forBot).nodes.find((node) => node.props["data-tour"] === "model"));
    return renderPart(forBot);
  };
  const modelMenu = (rendered: ReturnType<typeof renderPart>) =>
    rendered.nodes.find((node) => node.type === ModelMenu) as ReactElement<ComponentProps<typeof ModelMenu>> | undefined;
  const accountMenu = (rendered: ReturnType<typeof renderPart>) =>
    rendered.nodes.find((node) => node.type === AccountMenu) as ReactElement<ComponentProps<typeof AccountMenu>> | undefined;

  it("lists only the models of the account in use, so picking one never switches account", () => {
    fixture.instances = [claude(), work(), codex];
    const forBot = bot(undefined, "claude-work", "claude-sonnet-5-5");
    const opened = openPart(forBot);
    const groups = modelMenu(opened)!.props.groups;
    expect(groups.map((group) => group.instance.instanceId)).toEqual(["claude-work"]);
    expect(menu(opened.html).match(/Opus 5\.5/g)).toHaveLength(1);
    expect(menu(opened.html).match(/Sonnet 5\.5/g)).toHaveLength(1);
    modelMenu(opened)!.props.onPick(groups[0]!.instance, "claude-opus-5-5");
    expect(fixture.dispatch).toHaveBeenLastCalledWith(expect.objectContaining({
      type: "setModel", selection: expect.objectContaining({ instanceId: "claude-work", model: "claude-opus-5-5" }),
    }));
  });

  it("lists only signed-in accounts and the included AI in the header chip, keeps the dog's signed-out Grok with Sign in, and opens its sign-in", async () => {
    const { subscribeAddAccount } = await import("@/lib/add-account-request");
    const signedOutGrok: InstanceInfo = { ...grok, snapshot: { ...grok.snapshot, authenticated: false }, authentication: { method: "device-code", signOut: true } };
    const signedOutCursor: InstanceInfo = { ...cursor, snapshot: { ...cursor.snapshot, authenticated: false }, authentication: { method: "device-code", signOut: true } };
    const kimi = engine("laterdogAi", "laterdogAi", "Kimi", "subscription", [{ id: "kimi-k2.6", label: "Kimi K2.6" }]);
    fixture.instances = [claude(), signedOutGrok, signedOutCursor, kimi, work(false)];
    const opened = openPart(bot(undefined, "grok", "grok-5"));
    const rows = accountMenu(opened)!.props.rows;
    expect(rows.map((row) => [row.instance.instanceId, row.signIn])).toEqual([["claude", false], ["grok", true], ["laterdogAi", false]]);
    expect(menu(opened.html)).toContain(">Sign in</span>");
    const asked: unknown[] = [];
    const stop = subscribeAddAccount((request) => asked.push(request));
    accountMenu(opened)!.props.onPick(signedOutGrok);
    stop();
    expect(asked).toEqual([{ instanceId: "grok" }]);
    expect(fixture.dispatch).not.toHaveBeenCalled();
  });

  it("marks the chip with a key, not a recharging ring, when the account in use needs signing in, and signs in from the card and the menu", async () => {
    const { subscribeAddAccount } = await import("@/lib/add-account-request");
    const { ChatUsageButton } = await import("./ChatUsageButton");
    fixture.instances = [claude(), work()];
    fixture.planUsage = { fetchedAt: new Date(NOW).toISOString(), providers: [usageFor("claude", 80, 30)] };
    fixture.battery = { enabled: true, order: {}, resting: { claude: { since: new Date(NOW - 60_000).toISOString(), until: new Date(NOW + 1_800_000).toISOString(), why: "signInFailed" } } };
    const closed = renderPart(bot());
    expect(closed.nodes.some((node) => node.type === UsageRing)).toBe(false);
    expect(closed.html).toContain("data-sign-in-mark");
    expect(closed.html).not.toContain("data-sleeping-dog");
    const usage = closed.nodes.find((node): node is Node & ReactElement<ComponentProps<typeof ChatUsageButton>> => node.type === ChatUsageButton)!;
    expect(String(usage.props.title)).toMatch(/Needs signing in · Tries again at \d{1,2}:\d{2}/);
    const key = usage.props.mark as ReactElement<ComponentProps<typeof SignInMark>>;
    expect(key.type).toBe(SignInMark);
    expect(key.props).toMatchObject({ size: 20, glyph: 18, className: "text-ink" });
    const asked: unknown[] = [];
    const stop = subscribeAddAccount((request) => asked.push(request));
    usage.props.onSignIn!();
    const opened = openPart(bot());
    const row = accountMenu(opened)!.props.rows.find((candidate) => candidate.instance.instanceId === "claude")!;
    expect(row.signIn).toBe(true);
    accountMenu(opened)!.props.onPick(row.instance);
    stop();
    expect(asked).toEqual([{ instanceId: "claude" }, { instanceId: "claude" }]);
    expect(fixture.dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: "setModel" }));
    fixture.battery = undefined;
    fixture.planUsage = null;
  });

  it("keeps the account in use even when it is signed out, instead of moving to a ready one", () => {
    fixture.instances = [claude(false), work()];
    const opened = openPart(bot());
    const groups = modelMenu(opened)!.props.groups;
    expect(groups.map((group) => group.instance.instanceId)).toEqual(["claude"]);
    modelMenu(opened)!.props.onPick(groups[0]!.instance, "claude-opus-5-5");
    expect(fixture.dispatch).toHaveBeenLastCalledWith(expect.objectContaining({
      type: "setModel", selection: expect.objectContaining({ instanceId: "claude" }),
    }));
  });

  it("never changes the account whichever model is picked, on every kind of account in use", () => {
    fixture.instances = [claude(), work(), codex];
    for (const accountId of ["claude", "claude-work", "codex"]) {
      const forBot = bot(undefined, accountId, accountId === "codex" ? codex.models.options[0]!.id : "claude-sonnet-5-5");
      const opened = openPart(forBot);
      const menu = modelMenu(opened)!;
      expect(menu.props.groups.map((group) => group.instance.instanceId)).toEqual([accountId]);
      for (const entry of menu.props.groups[0]!.models) {
        menu.props.onPick(menu.props.groups[0]!.instance, entry.id);
        expect(fixture.dispatch).toHaveBeenLastCalledWith(expect.objectContaining({
          type: "setModel", selection: expect.objectContaining({ instanceId: accountId, model: entry.id }),
        }));
      }
    }
  });

  it("shows the account in use by its initials in the circle, reads its name out, and never prints the name beside the model", () => {
    fixture.instances = [claude(), work()];
    const named = renderPart(bot(undefined, "claude-work", "claude-sonnet-5-5"));
    expect(named.html).toMatch(/data-account-initials[^>]*>WP</);
    expect(named.html).toMatch(/aria-label="[^"]*Work Plan/);
    expect(named.html).not.toContain("data-model-account");
    expect(named.html).not.toContain(">Work Plan</span>");
    fixture.instances = [claude()];
    expect(renderPart(bot()).html).toMatch(/data-account-initials[^>]*>[A-Z?]{1,2}</);
  });

  it("keeps accounts, models and effort in the one menu, and the effort shows on the button only when it is not the usual one", () => {
    fixture.instances = [claude(), work()];
    const usual = renderPart(bot());
    expect(usual.html).not.toContain("data-model-effort");
    const opened = openPart(bot("high"));
    expect(accountMenu(opened)).toBeDefined();
    expect(modelMenu(opened)).toBeDefined();
    expect(opened.nodes.some((node) => node.type === EffortPanel)).toBe(true);
    expect(opened.html).toContain("data-model-effort");
    expect(opened.html).toContain(" · High");
  });

  it("keeps the menu open when another account is picked, so its models show next", () => {
    fixture.instances = [claude(), work()];
    const opened = openPart(bot());
    accountMenu(opened)!.props.onPick(work());
    expect(fixture.dispatch).toHaveBeenLastCalledWith(expect.objectContaining({
      type: "setModel", selection: expect.objectContaining({ instanceId: "claude-work" }),
    }));
    expect(renderPart(bot()).html).toContain("data-chat-ai-menu");
  });

  it("shows how full this chat is behind the usage ring, against the model's window when the turn did not say", () => {
    fixture.instances = [claude(true, claudeModels.map((option) => ({ ...option, contextWindow: 1_000_000 })))];
    const withTask = { ...bot(), tasks: [{ threadId: "thread-scout", title: "", createdAt: NOW,
      usage: { input: 0, output: 0, costUsd: null, turns: 3, context: { tokens: 46_000 } } }] };
    fixture.bots = [withTask];
    const usageButton = (rendered: ReturnType<typeof renderPart>) => rendered.nodes.find((node) => "reading" in node.props && "onSeeAll" in node.props);
    const shown = usageButton(renderPart(withTask));
    expect(shown?.props.reading).toBeTruthy();
    expect(chatContextFigure(shown!.props.reading as ChatContextReading)).toBe("46k of 1M · 5%");
    expect(String(shown?.props.title)).toContain("46k of 1M · 5%");
    expect(openPart(withTask).html).not.toContain("data-chat-context");
    fixture.bots = [];
    expect(usageButton(renderPart(bot()))).toBeUndefined();
  });

  it("shows every account as a compact row with what is left, and adds an account from the same menu", () => {
    fixture.instances = [claude(), work()];
    fixture.planUsage = { fetchedAt: new Date(NOW).toISOString(), providers: [usageFor("claude", 80, 30)] };
    const opened = openPart(bot());
    expect(opened.html).toContain("20% left");
    expect(opened.html).not.toContain("data-account-usage-details");
    expect(accountMenu(opened)!.props.onSettings).toBeUndefined();
    expect(accountMenu(opened)!.props.onAdd).toBeTypeOf("function");
  });

  it("shows the server's routed account while the selected account recharges", () => {
    fixture.instances = [claude(), codex];
    fixture.battery = { enabled: true, auto: true, order: {}, sequence: ["codex", "claude"],
      routed: { "thread-scout": { from: "claude", on: "codex", model: "gpt-5.5" } },
      resting: { claude: { until: new Date(NOW + 3_600_000).toISOString() } } };
    const closed = renderPart(bot());
    expect(closed.html).toContain('title="Running on Codex (ChatGPT) until Claude is back"');
    const opened = openPart(bot());
    const rows = accountMenu(opened)!.props.rows;
    expect(rows.map((row) => row.instance.instanceId)).toEqual(["codex", "claude"]);
    expect(rows[0]!.inUse).toBe(true);
    expect(rows[1]!.rest).toBeDefined();
    expect(rows.every((row) => !row.movable)).toBe(true);
    expect(opened.html).toContain("Automatically managed");
  });

  it("shows the pick at once while the dog still runs the old one, and says From the next message", () => {
    fixture.instances = [{ ...claude(), displayName: "jacob" }, { ...work(), displayName: "daniel" }];
    fixture.battery = { enabled: true, auto: true, order: {}, sequence: ["claude", "claude-work"],
      routed: {}, fromNextMessage: { "thread-scout": { from: "claude-work", on: "claude", model: "claude-sonnet-5-5" } }, resting: {} };
    const closed = renderPart(bot(undefined, "claude-work", "claude-opus-5-5"));
    expect(closed.html).toContain('title="From the next message"');
    expect(closed.html).toContain("Opus 5.5");
    expect(closed.html).not.toContain("Sonnet 5.5");
    expect(closed.html).toMatch(/data-account-initials[^>]*>D</);
    const opened = openPart(bot(undefined, "claude-work", "claude-opus-5-5"));
    expect(opened.html).toMatch(/data-model-routed[^>]*>From the next message</);
    const rows = accountMenu(opened)!.props.rows;
    expect(rows.find((row) => row.selected)?.instance.instanceId).toBe("claude-work");
    expect(rows.find((row) => row.inUse)?.instance.instanceId).toBe("claude");
  });

  it("says where the chat runs, until when the chosen account rests or that it has room again, and nothing once the person picks the account it runs on", () => {
    fixture.instances = [{ ...claude(), displayName: "jacob" }, { ...work(), displayName: "daniel" }];
    fixture.battery = { enabled: true, auto: true, order: {}, sequence: ["claude", "claude-work"],
      routed: { "thread-scout": { from: "claude", on: "claude-work", model: "claude-opus-5-5" } }, resting: {} };
    expect(renderPart(bot()).html).toContain('title="Running on daniel · jacob has room again"');
    fixture.battery = { enabled: true, auto: true, order: {}, sequence: ["claude", "claude-work"],
      routed: { "thread-scout": { from: "claude", on: "claude-work", model: "claude-opus-5-5" } }, resting: { claude: { until: new Date(NOW + 3_600_000).toISOString() } } };
    expect(renderPart(bot()).html).toContain('title="Running on daniel until jacob is back"');
    const picked = renderPart(bot(undefined, "claude-work")).html;
    expect(picked).not.toContain("is back");
    expect(picked).not.toContain("has room again");
  });

  it("shows the account the chat runs on, and no trace of a signed-out one it was saved on", () => {
    fixture.instances = [{ ...claude(false), displayName: "Old" }, { ...work(), displayName: "Work" }];
    fixture.battery = { enabled: true, auto: true, order: {}, sequence: ["claude-work", "claude"],
      routed: { "thread-scout": { from: "claude", on: "claude-work", model: "claude-opus-5-5" } }, resting: {} };
    expect(renderPart(bot()).html).not.toContain("Old");
    const opened = openPart(bot());
    expect(opened.html).not.toContain("data-model-routed");
    const rows = accountMenu(opened)!.props.rows;
    expect(rows.map((row) => [row.instance.instanceId, row.selected])).toEqual([["claude-work", true]]);
    accountMenu(opened)!.props.onPick(rows[0]!.instance);
    expect(fixture.dispatch).not.toHaveBeenCalled();
  });

  it("lets the menu reorder accounts once the server keeps an order", () => {
    fixture.instances = [claude(), work(), codex];
    const rows = () => accountMenu(renderPart(bot()))!.props.rows.map((row) => [row.instance.instanceId, row.movable]);
    openPart(bot());
    expect(rows()).toEqual([["claude", false], ["claude-work", false], ["codex", false]]);
    fixture.battery = { enabled: false, order: { claudeAgent: ["claude-work", "claude"], codex: ["codex"] }, resting: {} };
    expect(rows()).toEqual([["claude-work", true], ["claude", true], ["codex", true]]);
    expect(accountMenu(renderPart(bot()))!.props.onReorder).toBeTypeOf("function");
  });
});
