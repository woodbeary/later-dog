// @vitest-environment happy-dom
import { act, createElement, Fragment } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConfigStatus, InstanceInfo } from "@/state/store";
import { setLocale } from "@/lib/i18n";
import type { PlanProvider } from "./PlanUsage";

type State = { config: Pick<ConfigStatus, "accountBattery">; instances: InstanceInfo[] };
type SignInProps = { instanceId: string; autoStart?: boolean; compact?: boolean; browserPkce?: boolean; provider?: string; onSignedIn?: () => void; onCancelled?: () => void };
type Report = { providers: Array<Partial<PlanProvider> & { id: string }> };

const fixture = vi.hoisted(() => ({
  state: { config: {}, instances: [] } as unknown as State,
  listeners: new Set<() => void>(),
  api: vi.fn(),
  signIns: [] as Array<{ kind: "claude" | "device"; props: SignInProps }>,
  report: null as Report | null,
  loading: false,
  reload: vi.fn(),
  refreshInstances: vi.fn(),
  refreshModels: vi.fn(),
}));
function publish(next: Partial<State>) {
  fixture.state = { ...fixture.state, ...next };
  for (const listener of fixture.listeners) listener();
}

vi.mock("@/state/store", async () => {
  const { useSyncExternalStore } = await import("react");
  const subscribe = (listener: () => void) => {
    fixture.listeners.add(listener);
    return () => { fixture.listeners.delete(listener); };
  };
  const dispatch = (action: { type: string; config?: ConfigStatus; instances?: InstanceInfo[] }) => {
    if (action.type === "configStatus") publish({ config: action.config! });
    if (action.type === "instances") publish({ instances: action.instances! });
  };
  return {
    api: fixture.api,
    useStore: () => ({ state: useSyncExternalStore(subscribe, () => fixture.state), dispatch, refreshInstances: fixture.refreshInstances, refreshModels: fixture.refreshModels }),
  };
});
vi.mock("./PlanUsage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./PlanUsage")>()),
  usePlanUsage: () => ({ report: fixture.report, loading: fixture.loading, error: "", now: Date.now(), reload: fixture.reload }),
}));
vi.mock("./ClaudeSignIn", () => ({
  ClaudeSignIn: (props: SignInProps) => {
    fixture.signIns.push({ kind: "claude", props });
    return createElement("div", { "data-sign-in": "claude" });
  },
}));
vi.mock("./DeviceSignIn", () => ({
  DeviceSignIn: (props: SignInProps) => {
    fixture.signIns.push({ kind: "device", props });
    return createElement("div", { "data-sign-in": "device" });
  },
  deviceSignInProvider: (driverKind: string) => ({ grokAgent: "grok", cursorAgent: "cursor", codex: "codex" } as Record<string, string>)[driverKind] ?? null,
}));

const { AccountsPanel, AccountsRefresh, accountOrder, pollSignedIn, realAccount, removable, shownOrder, subscriptionAccounts, useCarryOn } = await import("./AccountsPanel");
const { requestAddAccount } = await import("@/lib/add-account-request");
const { AddAccountHost } = await import("./AddAccountHost");
const Settings = () => createElement(Fragment, null, createElement(AccountsRefresh), createElement(AccountsPanel), createElement(AddAccountHost));

const claude = (instanceId: string, displayName: string, snapshot: Partial<InstanceInfo["snapshot"]> = {}): InstanceInfo => ({
  instanceId, driverKind: "claudeAgent", displayName, access: "subscription",
  snapshot: { state: "available", authenticated: true, ...snapshot },
  models: { default: "claude-sonnet-5", options: [] },
  authentication: { method: "paste-code", signOut: true },
  claudeAccount: { configDir: `/fixture/${instanceId}`, signInCommand: "claude auth login", signInShell: "sh", isDefault: instanceId === "claude" },
});
const chatgpt = (instanceId: string, displayName: string, snapshot: Partial<InstanceInfo["snapshot"]> = {}): InstanceInfo => ({
  instanceId, driverKind: "codex", displayName, access: "subscription",
  snapshot: { state: "available", authenticated: true, chatgptPlan: true, ...snapshot },
  models: { default: "gpt-5", options: [] },
  authentication: { method: "browser-pkce", signOut: true },
});
const codexLogin = (snapshot: Partial<InstanceInfo["snapshot"]> = {}): InstanceInfo => ({
  instanceId: "codex", driverKind: "codex", displayName: "Codex", access: "subscription",
  snapshot: { state: "available", authenticated: true, ...snapshot },
  models: { default: "gpt-5", options: [] },
  authentication: { method: "device-code", signOut: true },
});
const grokAccount = (snapshot: Partial<InstanceInfo["snapshot"]> = {}): InstanceInfo => ({
  instanceId: "grok", driverKind: "grokAgent", displayName: "Grok", access: "subscription",
  snapshot: { state: "available", authenticated: true, ...snapshot },
  models: { default: "grok-4.7", options: [] },
  authentication: { method: "device-code", signOut: true },
});
const cursorAccount = (snapshot: Partial<InstanceInfo["snapshot"]> = {}): InstanceInfo => ({
  instanceId: "cursor", driverKind: "cursorAgent", displayName: "Cursor", access: "subscription",
  snapshot: { state: "available", authenticated: true, ...snapshot },
  models: { default: "auto", options: [] },
  authentication: { method: "device-code", signOut: true },
});
const includedKimi = (snapshot: Partial<InstanceInfo["snapshot"]> = {}): InstanceInfo => ({
  instanceId: "laterdogAi", driverKind: "laterdogAi", displayName: "Kimi", access: "subscription",
  snapshot: { state: "available", authenticated: true, ...snapshot },
  models: { default: "kimi-k2.6", options: [{ id: "kimi-k2.6", label: "Kimi K2.6" }] },
});
const antigravityAccount = (instanceId: string, displayName: string, snapshot: Partial<InstanceInfo["snapshot"]> = {}): InstanceInfo => ({
  instanceId, driverKind: "antigravityAgent", displayName, access: "subscription",
  snapshot: { state: "available", authenticated: true, ...snapshot },
  models: { default: "gemini-3.1-pro", options: [] },
  authentication: { method: "browser", signOut: false },
  install: { managed: { label: "Install Antigravity", downloadBytes: 681 * 1024 * 1024 } },
});
const geminiKeyAccount = (instanceId: string, displayName: string, snapshot: Partial<InstanceInfo["snapshot"]> = {}): InstanceInfo => ({
  instanceId, driverKind: "geminiAgent", displayName, access: "subscription",
  snapshot: { state: "available", authenticated: true, ...snapshot },
  models: { default: "gemini-2.5-pro", options: [] },
});
const claudeApi = (): InstanceInfo => ({ ...claude("claudeApi", "Claude API", { account: { method: "api-key" } }), access: "api" });
const signedInAs = (instanceId: string, email: string) => fixture.state.instances.map((item) =>
  item.instanceId === instanceId ? { ...item, snapshot: { ...item.snapshot, state: "available" as const, authenticated: true, account: { email } } } : item);
const signedOut = (instanceId: string) => fixture.state.instances.map((item) =>
  item.instanceId === instanceId ? { ...item, snapshot: { ...item.snapshot, authenticated: false, account: undefined } } : item);
const usage = (id: string, used: number | null, plan: string | null = "Max"): PlanProvider => ({
  id, name: id, driver: "claude", plan, ok: true, error: null, extra: [],
  fiveHour: {
    available: used !== null, remainingPercent: used === null ? null : 100 - used, usedPercent: used,
    resetsAt: used === null ? null : new Date(Date.now() + 2 * 3_600_000 + 30_000).toISOString(),
  },
  weekly: { available: false, remainingPercent: null, usedPercent: null, resetsAt: null },
});
const unchecked = (id: string): PlanProvider => ({ ...usage(id, null, null), ok: false, error: "Rate limited" });

let host: HTMLDivElement;
let root: Root;
const settle = () => act(async () => { for (let turn = 0; turn < 10; turn += 1) await Promise.resolve(); });
const all = (selector: string) => [...document.body.querySelectorAll<HTMLElement>(selector)];
const ids = () => all("[data-account]").map((element) => element.dataset.account);
const button = (label: string, within: ParentNode = document.body) =>
  [...within.querySelectorAll<HTMLButtonElement>("button")].find((element) => element.textContent?.trim() === label);
const row = (instanceId: string) => document.body.querySelector<HTMLElement>(`[data-account="${instanceId}"]`);
const box = (instanceId: string) => row(instanceId)!.querySelector<HTMLElement>("[data-account-row]")!;
const line = (instanceId: string) => row(instanceId)?.querySelector("p")?.textContent;
const rowButtons = (instanceId: string) => [...row(instanceId)!.querySelectorAll("button:not([aria-label])")].map((element) => element.textContent?.trim());
const removeButton = (name: string) => document.body.querySelector<HTMLButtonElement>(`[data-accounts-panel] button[aria-label="Remove ${name}"]`);
const usageOf = (instanceId: string) => row(instanceId)?.querySelector<HTMLElement>("[data-account-usage]") ?? null;
const stateOf = (instanceId: string) => row(instanceId)?.querySelector<HTMLElement>("[data-account-state]")?.textContent ?? null;
const empty = () => document.body.querySelector<HTMLElement>("[data-accounts-empty]");
const panelText = () => document.body.querySelector("[data-accounts-panel]")!.textContent ?? "";
const sheet = () => document.body.querySelector<HTMLElement>('[role="dialog"][aria-modal="true"]');
const toggle = () => document.body.querySelector<HTMLButtonElement>('[data-accounts-panel] [role="switch"]')!;
const click = async (element: HTMLElement | null | undefined) => {
  expect(element).toBeTruthy();
  await act(async () => element!.click());
  await settle();
};
const type = async (input: HTMLInputElement, value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const press = async (target: HTMLElement, key: string) => {
  await act(async () => target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })));
  await settle();
};
const lastSignIn = () => fixture.signIns.at(-1)!;
const remount = async (next: Partial<State>) => {
  await act(async () => root.unmount());
  fixture.state = { ...fixture.state, ...next };
  root = createRoot(host);
  await act(async () => root.render(createElement(Settings)));
};

beforeEach(async () => {
  setLocale("en");
  fixture.listeners.clear();
  fixture.signIns = [];
  fixture.loading = false;
  fixture.report = { providers: [{ id: "claude", plan: "Max" }, { id: "chatgpt", plan: "Plus" }] };
  fixture.state = {
    instances: [
      claude("claude", "Personal", { account: { email: "me@example.test" } }),
      claude("claude-work", "Work", { authenticated: false }),
      chatgpt("chatgpt", "ChatGPT", { account: { email: "me@openai.test" } }),
      claudeApi(),
    ],
    config: { accountBattery: { enabled: false, order: { claudeAgent: ["claude", "claude-work"], codex: ["chatgpt"] }, resting: {} } },
  };
  fixture.api.mockReset();
  fixture.reload.mockReset().mockResolvedValue(undefined);
  fixture.refreshInstances.mockReset().mockResolvedValue(undefined);
  fixture.refreshModels.mockReset().mockResolvedValue(undefined);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root.render(createElement(Settings)));
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  document.body.innerHTML = "";
  vi.useRealTimers();
});

describe("account on and off", () => {
  const switchFor = () => row("claude")!.querySelector<HTMLButtonElement>('[role="switch"]');

  it("turns an account off and back on without signing it out or removing it", async () => {
    const instances = fixture.state.instances.map((instance) => ({ ...instance, enabled: true }));
    await act(async () => publish({ instances }));
    const off = instances.map((instance) => instance.instanceId === "claude" ? { ...instance, enabled: false } : instance);
    fixture.api.mockResolvedValueOnce({ instances: off });
    await click(switchFor());
    expect(fixture.api).toHaveBeenLastCalledWith("/api/instances/claude", { method: "PATCH", body: JSON.stringify({ enabled: false }) });
    expect(switchFor()?.getAttribute("aria-checked")).toBe("false");
    expect(line("claude")).toBe("Off");
    expect(fixture.state.instances[0]?.snapshot.authenticated).toBe(true);
    fixture.api.mockResolvedValueOnce({ instances });
    await click(switchFor());
    expect(fixture.api).toHaveBeenLastCalledWith("/api/instances/claude", { method: "PATCH", body: JSON.stringify({ enabled: true }) });
    expect(switchFor()?.getAttribute("aria-checked")).toBe("true");
  });

  it("keeps the current state and shows a rejected change", async () => {
    await act(async () => publish({ instances: fixture.state.instances.map((instance) => ({ ...instance, enabled: true })) }));
    fixture.api.mockRejectedValueOnce(new Error("Wait for this account's turn to finish."));
    await click(switchFor());
    expect(switchFor()?.getAttribute("aria-checked")).toBe("true");
    expect(row("claude")?.querySelector('[role="alert"]')?.textContent).toContain("Wait for this account's turn to finish.");
  });
});

describe("account refresh", () => {
  it("refreshes usage, sign-ins and cooldowns together and accepts the new config", async () => {
    fixture.api.mockResolvedValueOnce({ accountBattery: { enabled: true, order: {}, resting: {} } });
    await click(document.body.querySelector<HTMLButtonElement>("[data-accounts-refresh]"));
    expect(fixture.reload).toHaveBeenCalledWith(true);
    expect(fixture.refreshInstances).toHaveBeenCalledOnce();
    expect(fixture.api).toHaveBeenCalledWith("/api/config");
    expect(fixture.state.config.accountBattery?.enabled).toBe(true);
    expect(document.body.querySelector<HTMLButtonElement>("[data-accounts-refresh]")?.disabled).toBe(false);
  });

  it("allows another refresh after one source fails", async () => {
    fixture.api.mockRejectedValueOnce(new Error("offline"));
    fixture.refreshInstances.mockRejectedValueOnce(new Error("offline"));
    await click(document.body.querySelector<HTMLButtonElement>("[data-accounts-refresh]"));
    expect(fixture.reload).toHaveBeenCalledWith(true);
    expect(document.body.querySelector<HTMLButtonElement>("[data-accounts-refresh]")?.disabled).toBe(false);
  });
});

describe("account helpers", () => {
  it("lists personal subscription accounts in the battery's order, and nothing an API key, a company or a policy owns", () => {
    const { instances, config } = fixture.state;
    expect(subscriptionAccounts(instances, config.accountBattery).map((item) => item.instanceId)).toEqual(["claude", "claude-work", "chatgpt"]);
    const more = [
      ...instances,
      claude("claude-new", "New"),
      claude("claude-key", "Key", { account: { method: "api-key" } }),
      { ...claude("company.claude", "Company"), readOnly: true, managed: { organizationId: "org", organizationName: "Org" } },
      { ...chatgpt("chatgpt-blocked", "Blocked"), policy: { organizationName: "Org", reason: "Not allowed" } },
      { ...chatgpt("openrouter", "Router"), access: "api" as const },
    ];
    expect(subscriptionAccounts(more, { order: { claudeAgent: ["claude-work", "claudeApi", "claude-key", "claude"], codex: ["chatgpt-blocked"] } }).map((item) => item.instanceId))
      .toEqual(["claude-work", "claude", "claude-new", "chatgpt"]);
    expect(subscriptionAccounts(instances, undefined).map((item) => item.instanceId)).toEqual(["claude", "claude-work", "chatgpt"]);
  });

  it("keeps the first account of each engine, and saves the shown order per engine", () => {
    const rows = subscriptionAccounts(fixture.state.instances, fixture.state.config.accountBattery);
    expect(rows.map(removable)).toEqual([false, true, false]);
    expect(removable(chatgpt("chatgpt-work", "Work"))).toBe(true);
    expect(removable(chatgpt("codex", "Codex"))).toBe(false);
    expect(accountOrder(rows)).toEqual({ claudeAgent: ["claude", "claude-work"], codex: ["chatgpt"] });
  });

  it("counts an account as real once it is signed in or was added, and a built-in one nobody signed in to as not", () => {
    expect(realAccount(claude("claude", "Claude"))).toBe(true);
    expect(realAccount(claude("claude", "Claude", { authenticated: false }))).toBe(false);
    expect(realAccount(claude("claude", "Claude", { state: "unavailable" }))).toBe(false);
    expect(realAccount(codexLogin({ authenticated: false }))).toBe(false);
    expect(realAccount(chatgpt("chatgpt", "ChatGPT plan", { authenticated: false }))).toBe(false);
    expect(realAccount(claude("claude-work", "Work", { authenticated: false }))).toBe(true);
    expect(realAccount(chatgpt("chatgpt-team", "Team", { authenticated: false }))).toBe(true);
  });

  it("on a Cloud home leaves out the built-in ChatGPT plan that cannot sign in there, but keeps an added one so it can be removed", () => {
    const blocked = { authenticated: false, state: "unavailable" as const, authenticationUnavailableReason: "Needs OpenAI's hosted-app approval." };
    const rows = subscriptionAccounts([claude("claude", "Claude"), chatgpt("chatgpt", "ChatGPT plan", blocked), chatgpt("chatgpt-old", "Old plan", blocked), codexLogin({ authenticated: false })], undefined);
    expect(rows.map((item) => item.instanceId)).toEqual(["claude", "chatgpt-old", "codex"]);
  });

  it("hides a leftover Codex login nobody signed in to, and keeps it once it is signed in", () => {
    const leftover = { ...codexLogin({ authenticated: false }), instanceId: "codex-2", displayName: "Codex 2" };
    expect(removable(leftover)).toBe(true);
    expect(realAccount(leftover)).toBe(false);
    expect(realAccount({ ...leftover, snapshot: { ...leftover.snapshot, authenticated: true } })).toBe(true);
  });

  it("puts the shown accounts in their new order and leaves a hidden one where it was", () => {
    const rows = [claude("claude", "Personal"), claude("claude-old", "Old", { authenticated: false }), claude("claude-work", "Work"), chatgpt("chatgpt", "ChatGPT")];
    expect(shownOrder(rows, ["claude-work", "claude", "chatgpt"])).toEqual({ claudeAgent: ["claude-work", "claude-old", "claude"], codex: ["chatgpt"] });
    expect(shownOrder(rows, ["chatgpt"])).toEqual({ claudeAgent: ["claude", "claude-old", "claude-work"], codex: ["chatgpt"] });
  });

  it("checks the fetched list after each wait until the account reads as signed in", async () => {
    const fetchSignedIn = vi.fn(async () => fetchSignedIn.mock.calls.length === 2);
    await expect(pollSignedIn(() => false, fetchSignedIn, [0, 0, 0, 0])).resolves.toBe(true);
    expect(fetchSignedIn).toHaveBeenCalledTimes(2);
    fetchSignedIn.mockClear();
    await expect(pollSignedIn(() => true, fetchSignedIn, [0])).resolves.toBe(true);
    expect(fetchSignedIn).not.toHaveBeenCalled();
    const never = vi.fn(async () => false);
    await expect(pollSignedIn(() => false, never, [0, 0, 0])).resolves.toBe(false);
    expect(never).toHaveBeenCalledTimes(3);
  });
});

describe("Accounts", () => {
  it("shows a paid credit balance beside the signed-in account", async () => {
    fixture.report = { providers: [{ ...usage("codex", 100, "Pro"), driver: "codex", credits: { unlimited: false, balance: "49383.7272235000" } }] };
    await remount({ instances: [codexLogin({ authenticated: true })] });
    expect(usageOf("codex")?.textContent).toBe("49,383.73 credits remaining");
  });

  it("lists only the account someone really has: no Codex or ChatGPT plan row they never added, and no usage error", async () => {
    fixture.report = { providers: [unchecked("claude")] };
    await remount({ instances: [
      claude("claude", "Claude"),
      codexLogin({ authenticated: false }),
      chatgpt("chatgpt", "ChatGPT plan", { authenticated: false }),
      claudeApi(),
    ] });
    expect(ids()).toEqual(["claude"]);
    expect(line("claude")).toBe("Signed in");
    expect(rowButtons("claude")).toEqual([]);
    expect(removeButton("Claude")).not.toBeNull();
    expect(usageOf("claude")).toBeNull();
    for (const noise of ["Codex", "ChatGPT plan", "Not signed in", "Couldn't check usage", "Checking usage", "No usage reported yet", "Sign out"]) {
      expect(panelText()).not.toContain(noise);
    }
    expect(button("Add account")).toBeDefined();
    expect(panelText()).not.toContain("Keep going when an account runs out");
  });

  it("shows nothing but the way to add one when no account is signed in", async () => {
    await remount({ instances: [
      claude("claude", "Claude", { authenticated: false }),
      codexLogin({ state: "unavailable", authenticated: undefined }),
      chatgpt("chatgpt", "ChatGPT plan", { authenticated: false }),
      claudeApi(),
    ] });
    expect(ids()).toEqual([]);
    expect(empty()?.textContent).toBe("No accounts yet. Add Claude, ChatGPT, Grok or Cursor to use a plan you already have.");
    expect(document.body.querySelector("[data-accounts-panel] [aria-label^='Remove']")).toBeNull();
    expect(button("Add account")).toBeDefined();
    expect(toggle()).toBeNull();
  });

  it("shows one row per real account with its name, email and plan, an X on each, and the carry-on switch off", () => {
    expect(ids()).toEqual(["claude", "claude-work", "chatgpt"]);
    expect(all("[data-account] button[aria-label^='Rename']").map((element) => element.textContent)).toEqual(["Personal", "Work", "ChatGPT"]);
    expect(line("claude")).toBe("me@example.test · Max");
    expect(line("claude-work")).toBe("Not signed in");
    expect(line("chatgpt")).toBe("me@openai.test · Plus");
    expect(rowButtons("claude")).toEqual([]);
    expect(rowButtons("claude-work")).toEqual(["Sign in"]);
    expect(rowButtons("chatgpt")).toEqual([]);
    expect(["Personal", "Work", "ChatGPT"].map((name) => removeButton(name)?.closest("[data-account]")?.getAttribute("data-account")))
      .toEqual(["claude", "claude-work", "chatgpt"]);
    expect(all("[data-account-usage]")).toEqual([]);
    expect(toggle().getAttribute("aria-checked")).toBe("false");
    expect(button("Add account")).toBeDefined();
    expect(document.body.textContent).not.toContain("Claude API");
    expect(document.body.innerHTML.match(/rounded-xl bg-card/g)).toHaveLength(1);
    expect(button("Refresh")).toBeUndefined();
    expect(document.body.querySelector('[data-accounts-refresh][aria-label="Refresh"]')).not.toBeNull();
  });

  it("lists Claude and a second Claude side by side, each removable", async () => {
    await remount({ instances: [
      claude("claude", "Personal", { account: { email: "me@example.test" } }),
      claude("claude-work", "Work", { account: { email: "work@example.test" } }),
      codexLogin({ authenticated: false }),
      chatgpt("chatgpt", "ChatGPT plan", { authenticated: false }),
    ] });
    expect(ids()).toEqual(["claude", "claude-work"]);
    expect(line("claude")).toBe("me@example.test · Max");
    expect(line("claude-work")).toBe("work@example.test");
    expect(removeButton("Personal")).not.toBeNull();
    expect(removeButton("Work")).not.toBeNull();
  });

  it("says signed in when a signed-in account has neither an email nor a plan to show", async () => {
    fixture.report = { providers: [] };
    await act(async () => publish({ instances: [claude("claude", "Personal")] }));
    expect(line("claude")).toBe("Signed in");
  });

  it("shows usage only when the report has real numbers, and nothing while it loads or when it could not be checked", async () => {
    fixture.report = null;
    fixture.loading = true;
    await remount({ instances: [
      claude("claude", "Personal", { account: { email: "me@example.test" } }),
      chatgpt("chatgpt", "ChatGPT", { account: { email: "me@openai.test" } }),
      claude("claude-work", "Work"),
    ] });
    expect(all("[data-account-usage]")).toEqual([]);
    expect(panelText()).not.toContain("Checking usage");

    fixture.loading = false;
    fixture.report = { providers: [unchecked("claude"), usage("chatgpt", null, "Plus"), usage("claude-work", 12)] };
    await act(async () => publish({}));
    expect(usageOf("claude")).toBeNull();
    expect(usageOf("chatgpt")).toBeNull();
    expect(usageOf("claude-work")?.textContent).toBe("88%");
    expect(usageOf("claude-work")?.getAttribute("title")).toContain("5-hour · 88% left · resets in 2h");
    expect(box("claude-work").querySelector('[role="meter"]')!.getAttribute("aria-valuenow")).toBe("88");
    expect(box("claude").querySelector('[role="meter"]')).toBeNull();
    expect(line("claude")).toBe("me@example.test");
    expect(line("chatgpt")).toBe("me@openai.test · Plus");
    for (const noise of ["Couldn't check usage", "No usage reported yet", "Checking usage"]) expect(panelText()).not.toContain(noise);
  });

  it("keeps each row the same height while its email, plan and usage arrive", async () => {
    fixture.report = null;
    await remount({ instances: [claude("claude", "Personal"), chatgpt("chatgpt", "ChatGPT")] });
    const shape = (instanceId: string) => ({
      box: box(instanceId).className,
      lines: [...box(instanceId).querySelector("[data-account-text]")!.children].map((child) => `${child.tagName}.${child.className}`),
    });
    const before = shape("claude");
    expect(before.box).toContain("min-h-16");
    expect(before.lines).toHaveLength(3);
    expect(before.lines[1]).toContain("h-4");
    expect(before.lines[2]).toContain("h-4");
    expect(box("claude").querySelector('[role="meter"]')).toBeNull();
    expect(line("claude")).toBe("Signed in");

    fixture.report = { providers: [usage("claude", 40)] };
    await act(async () => publish({ instances: signedInAs("claude", "me@example.test") }));
    expect(line("claude")).toBe("me@example.test · Max");
    expect(usageOf("claude")?.textContent).toBe("60%");
    expect(box("claude").querySelector('[role="meter"]')!.getAttribute("aria-valuenow")).toBe("60");
    expect(usageOf("claude")?.parentElement).toBe(box("claude"));
    expect(shape("claude")).toEqual(before);
    expect(box("chatgpt").className).toBe(before.box);
  });

  it("holds the list's place with a row of the same height until the accounts arrive", async () => {
    await remount({ instances: [] });
    const skeleton = document.body.querySelector<HTMLElement>("[data-account-skeleton]");
    expect(skeleton).not.toBeNull();
    expect(skeleton!.getAttribute("aria-hidden")).toBe("true");
    const fixed = skeleton!.className;
    expect(fixed).toContain("min-h-16");
    expect(ids()).toEqual([]);
    expect(empty()).toBeNull();

    await act(async () => publish({ instances: [claude("claude", "Personal"), chatgpt("chatgpt", "ChatGPT plan", { authenticated: false })] }));
    expect(document.body.querySelector("[data-account-skeleton]")).toBeNull();
    expect(ids()).toEqual(["claude"]);
    expect(box("claude").className).toBe(fixed);

    await remount({ instances: [] });
    await act(async () => publish({ instances: [claude("claude", "Claude", { authenticated: false })] }));
    expect(empty()!.className).toBe(fixed);
  });

  it("sleeps at a verified full limit while keeping zero remaining visible", async () => {
    fixture.report = { providers: [usage("claude", 100), usage("chatgpt", 99.6)] };
    await remount({});
    expect(box("claude").querySelector("[data-sleeping-dog]")).not.toBeNull();
    expect(usageOf("claude")?.textContent).toBe("0%");
    expect(box("claude").querySelector("[data-recharge]")).toBeNull();
    expect(box("chatgpt").querySelector("[data-sleeping-dog]")).toBeNull();
  });

  it("puts a resting account to sleep with a line that recharges until it is back", async () => {
    const since = new Date(Date.now() - 3_600_000).toISOString();
    const until = new Date(Date.now() + 3_600_000).toISOString();
    await act(async () => publish({ config: { accountBattery: { ...fixture.state.config.accountBattery!, resting: { claude: { since, until, kind: "weekly" } } } } }));
    expect(usageOf("claude")?.textContent).toMatch(/^Back at /);
    expect(usageOf("claude")?.getAttribute("title")).toMatch(/^Back at .+ · in (59m|1h)$/);
    expect(box("claude").firstElementChild?.querySelector("[data-sleeping-dog]")).not.toBeNull();
    expect(usageOf("claude")?.querySelector("[data-sleeping-dog]")).toBeNull();
    expect(box("claude").querySelector("[data-recharge]")!.getAttribute("data-recharge")).toBe("50");
    expect(box("claude").querySelector('[role="meter"]')).toBeNull();
    expect(usageOf("chatgpt")).toBeNull();
  });

  it("says a signed-in account whose sign-in stopped working needs signing in, offers Sign in, and never sleeps it", async () => {
    const until = new Date(Date.now() + 1_800_000).toISOString();
    await act(async () => publish({ config: { accountBattery: { ...fixture.state.config.accountBattery!, resting: { claude: { since: new Date().toISOString(), until, why: "signInFailed" } } } } }));
    expect(stateOf("claude")).toMatch(/^Needs signing in · Tries again at (?:[A-Z][a-z]{2} \d{1,2}, )?\d{1,2}:\d{2}/);
    expect(usageOf("claude")).toBeNull();
    expect(box("claude").querySelector("[data-sleeping-dog]")).toBeNull();
    expect(box("claude").querySelector("[data-recharge]")).toBeNull();
    await click(button("Sign in", box("claude")));
    expect(lastSignIn()).toMatchObject({ kind: "claude", props: { instanceId: "claude" } });
  });

  it("reads a sign-in rest from a home that sends no reason by its kind, and shows no time once the account is signed out", async () => {
    const until = new Date(Date.now() + 3_600_000).toISOString();
    await act(async () => publish({ config: { accountBattery: { ...fixture.state.config.accountBattery!, resting: { claude: { until, kind: "setup" } } } } }));
    expect(stateOf("claude")).toMatch(/^Needs signing in · Tries again at /);
    expect(stateOf("claude-work")).not.toMatch(/Needs signing in/);
    await act(async () => publish({ config: { accountBattery: { ...fixture.state.config.accountBattery!, resting: { claude: { until, why: "signedOut" } } } } }));
    expect(stateOf("claude")).toBe("Needs signing in");
    expect(button("Sign in", box("claude"))).not.toBeNull();
  });

  it("renames an account inline once and takes the server's list", async () => {
    await click(row("claude-work")!.querySelector<HTMLButtonElement>('[aria-label="Rename Work"]'));
    const input = row("claude-work")!.querySelector<HTMLInputElement>('input[aria-label="Account name"]')!;
    expect(input.value).toBe("Work");
    expect(box("claude-work").className).toContain("min-h-16");
    await type(input, "Office");
    fixture.api.mockResolvedValueOnce({ instances: fixture.state.instances.map((item) => item.instanceId === "claude-work" ? { ...item, displayName: "Office" } : item) });
    await press(input, "Enter");
    expect(fixture.api).toHaveBeenCalledTimes(1);
    expect(fixture.api).toHaveBeenCalledWith("/api/instances/claude-work", { method: "PATCH", body: JSON.stringify({ displayName: "Office" }) });
    expect(row("claude-work")!.querySelector('[aria-label="Rename Office"]')?.textContent).toBe("Office");
    expect(removeButton("Office")).not.toBeNull();
    expect(row("claude-work")!.querySelector('[role="alert"]')).toBeNull();
  });

  it("leaves the name alone when Escape cancels the edit", async () => {
    await click(row("claude")!.querySelector<HTMLButtonElement>('[aria-label="Rename Personal"]'));
    const input = row("claude")!.querySelector<HTMLInputElement>("input")!;
    await type(input, "Something else");
    await press(input, "Escape");
    expect(fixture.api).not.toHaveBeenCalled();
    expect(row("claude")!.querySelector("input")).toBeNull();
    expect(row("claude")!.querySelector('[aria-label="Rename Personal"]')).not.toBeNull();
  });

  it("saves the carry-on switch with the shown order and takes the server's config", async () => {
    fixture.api.mockResolvedValueOnce({ accountBattery: { enabled: true, order: { claudeAgent: ["claude", "claude-work"], codex: ["chatgpt"] }, resting: {} } });
    await click(toggle());
    expect(fixture.api).toHaveBeenCalledWith("/api/config", { method: "PUT", body: JSON.stringify({ accountBattery: { enabled: true, auto: false, order: { claudeAgent: ["claude", "claude-work"], codex: ["chatgpt"] }, sequence: ["claude", "claude-work", "chatgpt"] } }) });
    expect(toggle().getAttribute("aria-checked")).toBe("true");
  });

  it("says so when the switch could not be saved", async () => {
    fixture.api.mockRejectedValueOnce(new Error("Could not reach this server."));
    await click(toggle());
    expect(toggle().getAttribute("aria-checked")).toBe("false");
    expect(document.body.querySelector('[data-accounts-panel] [role="alert"]')?.textContent).toBe("Could not reach this server.");
  });

  it("asks before signing a built-in account out, then removes it, when another account remains", async () => {
    fixture.api.mockResolvedValueOnce({ instances: signedOut("chatgpt") });
    await click(removeButton("ChatGPT"));
    expect(fixture.api).not.toHaveBeenCalled();
    expect(row("chatgpt")!.textContent).toContain("This signs ChatGPT out on this Mac.");
    await click(button("Remove", row("chatgpt")!));
    expect(fixture.api).toHaveBeenCalledTimes(1);
    expect(fixture.api).toHaveBeenCalledWith("/api/instances/chatgpt/auth/sign-out", { method: "POST" });
    expect(ids()).toEqual(["claude", "claude-work"]);
    expect(panelText()).not.toContain("ChatGPT");
  });

  it("signs an added account out before deleting it, so removing it leaves no sign-in behind", async () => {
    await act(async () => publish({ instances: [...fixture.state.instances, claude("claude-side", "Side", { account: { email: "side@example.test" } })] }));
    fixture.api
      .mockResolvedValueOnce({ instances: signedOut("claude-side") })
      .mockResolvedValueOnce({ instances: fixture.state.instances.filter((item) => item.instanceId !== "claude-side") });
    await click(removeButton("Side"));
    await click(button("Remove", row("claude-side")!));
    expect(fixture.api.mock.calls).toEqual([
      ["/api/instances/claude-side/auth/sign-out", { method: "POST" }],
      ["/api/instances/claude-side", { method: "DELETE" }],
    ]);
    expect(ids()).toEqual(["claude", "claude-work", "chatgpt"]);
  });

  it("deletes an added account that never signed in without trying to sign it out", async () => {
    fixture.api.mockResolvedValueOnce({ instances: fixture.state.instances.filter((item) => item.instanceId !== "claude-work") });
    await click(removeButton("Work"));
    expect(fixture.api.mock.calls).toEqual([["/api/instances/claude-work", { method: "DELETE" }]]);
    expect(ids()).toEqual(["claude", "chatgpt"]);
  });

  it("asks inline, in the same row, before signing someone out of their only account", async () => {
    await remount({ instances: [
      claude("claude", "Personal", { account: { email: "me@example.test" } }),
      claude("claude-work", "Work", { authenticated: false }),
      codexLogin({ authenticated: false }),
    ] });
    const fixed = box("claude").className;
    await click(removeButton("Personal"));
    expect(fixture.api).not.toHaveBeenCalled();
    expect(box("claude").className).toBe(fixed);
    expect(line("claude")).toBe("Remove Personal?");
    expect(row("claude")!.textContent).toContain("It's your only account.");
    expect(rowButtons("claude")).toEqual(["Cancel", "Remove"]);
    expect(document.activeElement?.textContent).toBe("Cancel");
    expect(document.body.querySelector('[role="alertdialog"]')).toBeNull();

    await click(button("Cancel", row("claude")!));
    expect(line("claude")).toBe("me@example.test · Max");
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Remove Personal");

    await click(removeButton("Personal"));
    await press(button("Cancel", row("claude")!)!, "Escape");
    expect(line("claude")).toBe("me@example.test · Max");
    expect(fixture.api).not.toHaveBeenCalled();

    await click(removeButton("Personal"));
    fixture.api.mockResolvedValueOnce({ instances: signedOut("claude") });
    await click(button("Remove", row("claude")!));
    expect(fixture.api.mock.calls).toEqual([["/api/instances/claude/auth/sign-out", { method: "POST" }]]);
    expect(ids()).toEqual(["claude-work"]);

    fixture.api.mockResolvedValueOnce({ instances: fixture.state.instances.filter((item) => item.instanceId !== "claude-work") });
    await click(removeButton("Work"));
    expect(ids()).toEqual([]);
    expect(empty()).not.toBeNull();
  });

  it("keeps the row and says why when the server will not remove it", async () => {
    fixture.api.mockRejectedValueOnce(new Error("Choose another account for the bots and default model using this account before removing it."));
    await click(removeButton("Work"));
    expect(ids()).toEqual(["claude", "claude-work", "chatgpt"]);
    expect(row("claude-work")!.querySelector('[role="alert"]')?.textContent).toBe("Choose another account for the bots and default model using this account before removing it.");
    expect(box("claude-work").className).toContain("min-h-16");
    expect(removeButton("Work")!.disabled).toBe(false);
  });

  it("shows an added account as signed out, with the reason, when it signed out but could not be deleted", async () => {
    await act(async () => publish({ instances: [...fixture.state.instances, claude("claude-side", "Side", { account: { email: "side@example.test" } })] }));
    fixture.api
      .mockResolvedValueOnce({ instances: signedOut("claude-side") })
      .mockRejectedValueOnce(new Error("Choose another account for the bots and default model using this account before removing it."));
    await click(removeButton("Side"));
    await click(button("Remove", row("claude-side")!));
    expect(fixture.api).toHaveBeenCalledTimes(2);
    expect(ids()).toContain("claude-side");
    expect(line("claude-side")).toBe("Not signed in");
    expect(rowButtons("claude-side")).toEqual(["Sign in"]);
    expect(row("claude-side")!.querySelector('[role="alert"]')?.textContent).toContain("Choose another account");
  });

  it("keeps a row in place when its sign-in drops while the panel is open, until it is removed", async () => {
    await act(async () => publish({ instances: signedOut("claude") }));
    expect(ids()).toEqual(["claude", "claude-work", "chatgpt"]);
    expect(line("claude")).toBe("Not signed in");
    expect(rowButtons("claude")).toEqual(["Sign in"]);
    await click(removeButton("Personal"));
    expect(fixture.api).not.toHaveBeenCalled();
    expect(ids()).toEqual(["claude-work", "chatgpt"]);
    await act(async () => publish({ instances: signedInAs("claude", "me@example.test") }));
    expect(ids()).toEqual(["claude", "claude-work", "chatgpt"]);
  });

  it("adds a Claude account: pick, name, sign in, and the row is signed in with its email when the sheet closes", async () => {
    expect(sheet()).toBeNull();
    await click(button("Add account"));
    expect(sheet()?.getAttribute("aria-label")).toBe("Add account");
    await click(button("Claude", sheet()!));
    expect(sheet()?.getAttribute("aria-label")).toBe("Name this Claude account");
    const input = sheet()!.querySelector<HTMLInputElement>('input[placeholder="Work"]')!;
    expect(button("Continue", sheet()!)!.disabled).toBe(true);
    await type(input, "Side project");
    fixture.api.mockResolvedValueOnce({ instanceId: "claude-side", instances: [...fixture.state.instances, claude("claude-side", "Side project", { authenticated: false })] });
    await click(button("Continue", sheet()!));
    expect(fixture.api).toHaveBeenCalledWith("/api/instances/claude-accounts", { method: "POST", body: JSON.stringify({ displayName: "Side project" }) });
    expect(sheet()?.getAttribute("aria-label")).toBe("Sign in to Side project");
    expect(sheet()!.querySelector('[data-sign-in="claude"]')).not.toBeNull();
    expect(lastSignIn().props).toMatchObject({ instanceId: "claude-side", autoStart: true, compact: true });

    await act(async () => publish({ instances: signedInAs("claude-side", "side@example.test") }));
    await act(async () => lastSignIn().props.onSignedIn!());
    await settle();
    expect(sheet()).toBeNull();
    expect(row("claude-side")!.querySelector('[aria-label="Rename Side project"]')?.textContent).toBe("Side project");
    expect(line("claude-side")).toBe("side@example.test");
    expect(rowButtons("claude-side")).toEqual([]);
    expect(removeButton("Side project")).not.toBeNull();
    expect(fixture.api).toHaveBeenCalledTimes(1);
    expect(document.body.querySelector('[data-accounts-refresh][aria-label="Refresh"]')).not.toBeNull();
  });

  it("signs in to the built-in Claude or ChatGPT account when it has no sign-in yet, instead of naming a new one", async () => {
    await remount({ instances: [
      claude("claude", "Claude", { authenticated: false }),
      codexLogin({ authenticated: false }),
      chatgpt("chatgpt", "ChatGPT plan", { authenticated: false }),
    ] });
    await click(button("Add account"));
    await click(button("Claude", sheet()!));
    expect(sheet()?.getAttribute("aria-label")).toBe("Sign in to Claude");
    expect(lastSignIn()).toMatchObject({ kind: "claude", props: { instanceId: "claude", autoStart: true, compact: true } });
    await act(async () => publish({ instances: signedInAs("claude", "me@example.test") }));
    await act(async () => lastSignIn().props.onSignedIn!());
    await settle();
    expect(sheet()).toBeNull();
    expect(ids()).toEqual(["claude"]);
    expect(line("claude")).toBe("me@example.test · Max");

    await click(button("Add account"));
    await click(button("ChatGPT", sheet()!));
    expect(sheet()?.getAttribute("aria-label")).toBe("Sign in to ChatGPT plan");
    expect(lastSignIn()).toMatchObject({ kind: "device", props: { instanceId: "chatgpt", browserPkce: true, autoStart: true } });
    await act(async () => lastSignIn().props.onCancelled!());
    expect(sheet()).toBeNull();
    expect(ids()).toEqual(["claude"]);
    expect(fixture.api).not.toHaveBeenCalled();
  });

  it("adds the one Grok account with xAI's code, lists it, and signs it out from its row", async () => {
    await remount({ instances: [claude("claude", "Claude"), grokAccount({ authenticated: false })] });
    expect(ids()).toEqual(["claude"]);
    await click(button("Add account"));
    expect(all("[data-account-engine]").map((tile) => tile.dataset.accountEngine)).toEqual(["claudeAgent", "codex", "grokAgent", "antigravityAgent", "geminiAgent"]);
    await click(button("Grok", sheet()!));
    expect(sheet()?.getAttribute("aria-label")).toBe("Sign in to Grok");
    expect(lastSignIn()).toMatchObject({ kind: "device", props: { instanceId: "grok", browserPkce: false, provider: "grok", autoStart: true } });
    await act(async () => publish({ instances: signedInAs("grok", "me@example.test") }));
    await act(async () => lastSignIn().props.onSignedIn!());
    await settle();
    expect(sheet()).toBeNull();
    expect(ids()).toEqual(["claude", "grok"]);
    expect(document.body.querySelector('[data-accounts-panel] [role="switch"]')).toBeNull();
    expect(document.body.querySelector("[data-accounts-panel] [data-account-grip]")).toBeNull();

    await click(button("Add account"));
    expect(all("[data-account-engine]").map((tile) => tile.dataset.accountEngine)).toEqual(["claudeAgent", "codex", "grokAgent", "antigravityAgent", "geminiAgent"]);
    const grokTile = sheet()!.querySelector<HTMLButtonElement>('[data-account-engine="grokAgent"]')!;
    expect(grokTile.disabled).toBe(true);
    expect(grokTile.textContent).toBe("GrokSigned in");
    await press(sheet()!, "Escape");

    fixture.api.mockResolvedValueOnce({ instances: signedOut("grok") });
    await click(removeButton("Grok"));
    await click(button("Remove", row("grok")!));
    expect(fixture.api).toHaveBeenCalledWith("/api/instances/grok/auth/sign-out", { method: "POST" });
    expect(fixture.api).not.toHaveBeenCalledWith("/api/instances/grok", { method: "DELETE" });
  });

  it("adds Cursor from its own tile with Cursor's sign-in, lists it, and signs it out from its row", async () => {
    await remount({ instances: [claude("claude", "Claude"), grokAccount({ authenticated: false }), cursorAccount({ authenticated: false })] });
    await click(button("Add account"));
    expect(all("[data-account-engine]").map((tile) => tile.dataset.accountEngine)).toEqual(["claudeAgent", "codex", "grokAgent", "cursorAgent", "antigravityAgent", "geminiAgent"]);
    await click(button("Cursor", sheet()!));
    expect(sheet()?.getAttribute("aria-label")).toBe("Sign in to Cursor");
    expect(lastSignIn()).toMatchObject({ kind: "device", props: { instanceId: "cursor", browserPkce: false, provider: "cursor", autoStart: true } });
    await act(async () => publish({ instances: signedInAs("cursor", "me@cursor.test") }));
    await act(async () => lastSignIn().props.onSignedIn!());
    await settle();
    expect(sheet()).toBeNull();
    expect(ids()).toEqual(["claude", "cursor"]);
    expect(line("cursor")).toBe("me@cursor.test");

    fixture.api.mockResolvedValueOnce({ instances: signedOut("cursor") });
    await click(removeButton("Cursor"));
    await click(button("Remove", row("cursor")!));
    expect(fixture.api).toHaveBeenCalledWith("/api/instances/cursor/auth/sign-out", { method: "POST" });
    expect(fixture.api).not.toHaveBeenCalledWith("/api/instances/cursor", { method: "DELETE" });
  });

  it("opens the Add sheet straight on Cursor's sign-in when another screen asks for Cursor", async () => {
    await remount({ instances: [claude("claude", "Claude"), cursorAccount({ authenticated: false })] });
    await act(async () => requestAddAccount("cursorAgent"));
    await settle();
    expect(sheet()?.getAttribute("aria-label")).toBe("Sign in to Cursor");
    expect(lastSignIn()).toMatchObject({ kind: "device", props: { instanceId: "cursor", provider: "cursor" } });
  });

  it("shows the included free AI with its daily allowance in the list and in the Add sheet, with nothing to remove", async () => {
    await remount({ instances: [claude("claude", "Claude"), includedKimi()] });
    const panelRow = document.body.querySelector<HTMLElement>('[data-accounts-panel] [data-included-ai="ready"]');
    expect(panelRow?.textContent).toBe("DeepSeek and GrokFree · a daily allowance that resets at midnight UTCIncluded");
    expect(panelRow?.querySelector("button")).toBeNull();
    expect(ids()).toEqual(["claude"]);
    await click(button("Add account"));
    expect(sheet()!.querySelector('[data-included-ai="ready"]')?.textContent).toContain("daily allowance");
    expect(fixture.api).not.toHaveBeenCalled();
  });

  it("says why the included free AI is off and offers the free trial when there is one", async () => {
    fixture.api.mockImplementation(async (path: string) => {
      if (path === "/api/computers/trial") return { state: "offered", minutes: 60, days: 7, ai: true };
      throw new Error(`unexpected ${path}`);
    });
    await remount({ instances: [claude("claude", "Claude"), includedKimi({ state: "unavailable", authenticated: undefined, reason: "Start the free trial to use the free models." })] });
    await settle();
    const off = document.body.querySelector<HTMLElement>('[data-accounts-panel] [data-included-ai="off"]');
    expect(off?.textContent).toContain("Start the free trial to use the free models.");
    expect(button("Try free", off!)).toBeDefined();
  });

  it("leaves the included free AI out where the server has none", () => {
    expect(document.body.querySelector("[data-included-ai]")).toBeNull();
  });

  it("fetches the list again when the sign-in's snapshot lags, and still ends signed in without a refresh press", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await click(button("Sign in", row("claude-work")!));
    expect(sheet()?.getAttribute("aria-label")).toBe("Sign in to Work");
    expect(lastSignIn().props.instanceId).toBe("claude-work");
    fixture.api.mockImplementation(async (path: string) => {
      if (path !== "/api/instances") throw new Error(`unexpected ${path}`);
      return { instances: signedInAs("claude-work", "work@example.test") };
    });
    await act(async () => lastSignIn().props.onSignedIn!());
    await settle();
    expect(sheet()).not.toBeNull();
    expect(fixture.api).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });
    await settle();
    expect(fixture.api).toHaveBeenCalledTimes(1);
    expect(sheet()).toBeNull();
    expect(line("claude-work")).toBe("work@example.test");
    expect(rowButtons("claude-work")).toEqual([]);
  });

  it("adds a ChatGPT account through the browser sign-in and ends with the row signed in", async () => {
    await click(button("Add account"));
    await click(button("ChatGPT", sheet()!));
    expect(sheet()?.getAttribute("aria-label")).toBe("Name this ChatGPT account");
    await type(sheet()!.querySelector<HTMLInputElement>("input")!, "Team");
    fixture.api.mockResolvedValueOnce({ instanceId: "chatgpt-team", instances: [...fixture.state.instances, chatgpt("chatgpt-team", "Team", { authenticated: false })] });
    await click(button("Continue", sheet()!));
    expect(fixture.api).toHaveBeenCalledWith("/api/instances/chatgpt-accounts", { method: "POST", body: JSON.stringify({ displayName: "Team" }) });
    expect(sheet()!.querySelector('[data-sign-in="device"]')).not.toBeNull();
    expect(lastSignIn().props).toMatchObject({ instanceId: "chatgpt-team", browserPkce: true, autoStart: true, compact: true });
    await act(async () => publish({ instances: signedInAs("chatgpt-team", "team@openai.test") }));
    await act(async () => lastSignIn().props.onSignedIn!());
    await settle();
    expect(sheet()).toBeNull();
    expect(line("chatgpt-team")).toBe("team@openai.test · ChatGPT");
    expect(rowButtons("chatgpt-team")).toEqual([]);
  });

  it("on a Cloud home adds ChatGPT as its own account with the device code, never the plan sign-in it cannot finish", async () => {
    const blocked = { authenticated: false, state: "unavailable" as const, chatgptPlan: true, authenticationUnavailableReason: "Needs OpenAI's hosted-app approval." };
    await remount({ instances: [claude("claude", "Claude"), chatgpt("chatgpt", "ChatGPT plan", blocked)] });
    expect(ids()).toEqual(["claude"]);
    await click(button("Add account"));
    await click(button("ChatGPT", sheet()!));
    expect(sheet()?.getAttribute("aria-label")).toBe("Name this ChatGPT account");
    await type(sheet()!.querySelector<HTMLInputElement>("input")!, "Anthony");
    const added = { ...codexLogin({ authenticated: false }), instanceId: "codex-anthony", displayName: "Anthony" };
    fixture.api.mockResolvedValueOnce({ instanceId: "codex-anthony", instances: [...fixture.state.instances, added] });
    await click(button("Continue", sheet()!));
    expect(fixture.api).toHaveBeenCalledWith("/api/instances/chatgpt-accounts", { method: "POST", body: JSON.stringify({ displayName: "Anthony" }) });
    expect(lastSignIn()).toMatchObject({ kind: "device", props: { instanceId: "codex-anthony", browserPkce: false, autoStart: true } });
  });

  it("keeps the half-added account listed when the sign-in is cancelled, ready to sign in later", async () => {
    await click(button("Add account"));
    await click(button("Claude", sheet()!));
    await type(sheet()!.querySelector<HTMLInputElement>("input")!, "Later");
    fixture.api.mockResolvedValueOnce({ instanceId: "claude-later", instances: [...fixture.state.instances, claude("claude-later", "Later", { authenticated: false })] });
    await click(button("Continue", sheet()!));
    await act(async () => lastSignIn().props.onCancelled!());
    expect(sheet()).toBeNull();
    expect(line("claude-later")).toBe("Not signed in");
    expect(rowButtons("claude-later")).toEqual(["Sign in"]);
    expect(removeButton("Later")).not.toBeNull();
  });

  it("shows the server's refusal to add an account and stays on the name step", async () => {
    await click(button("Add account"));
    await click(button("Claude", sheet()!));
    await type(sheet()!.querySelector<HTMLInputElement>("input")!, "Work");
    fixture.api.mockRejectedValueOnce(new Error("An account with that name already exists."));
    await click(button("Continue", sheet()!));
    expect(sheet()?.getAttribute("aria-label")).toBe("Name this Claude account");
    expect(sheet()!.querySelector('[role="alert"]')?.textContent).toBe("An account with that name already exists.");
    await click(button("Back", sheet()!));
    expect(sheet()?.getAttribute("aria-label")).toBe("Add account");
  });

  it("says the account is gone when it disappears while signing in", async () => {
    await click(button("Sign in", row("claude-work")!));
    await act(async () => publish({ instances: fixture.state.instances.filter((item) => item.instanceId !== "claude-work") }));
    expect(sheet()!.querySelector('[role="alert"]')?.textContent).toBe("This account is no longer here.");
  });

  it("opens the Add sheet when another screen asks for another account", async () => {
    await act(async () => requestAddAccount());
    expect(sheet()?.getAttribute("aria-label")).toBe("Add account");
    await click(button("Cancel", sheet()!));
    expect(sheet()).toBeNull();
  });
});

describe("the Add account sheet", () => {
  it("offers Claude, ChatGPT, Grok, Cursor, Antigravity and a Gemini API key with no More providers list", async () => {
    await remount({ instances: [...fixture.state.instances, { instanceId: "openrouter", driverKind: "openai-compat", displayName: "OpenRouter", access: "api", snapshot: { state: "available", authenticated: false }, models: { default: "", options: [] } } as InstanceInfo] });
    await click(button("Add account"));
    const tiles = all("[data-account-engine]").map((element) => element.dataset.accountEngine);
    expect(tiles.slice(0, 2)).toEqual(["claudeAgent", "codex"]);
    expect(tiles.every((tile) => ["claudeAgent", "codex", "grokAgent", "cursorAgent", "antigravityAgent", "geminiAgent"].includes(tile!))).toBe(true);
    expect(sheet()!.querySelector("[data-more-providers-toggle], [data-more-providers], [data-key-provider]")).toBeNull();
    expect(sheet()!.textContent).not.toContain("More providers");
    expect(sheet()!.textContent).not.toContain("OpenRouter");
  });
});

describe("Google accounts in the Add account sheet", () => {
  const keyUse = (use: "free" | "paid") => sheet()!.querySelector<HTMLButtonElement>(`[data-gemini-key-use="${use}"]`)!;

  it("adds a Gemini API key with its name, the key and how it may be used, then lists it", async () => {
    await click(button("Add account"));
    await click(button("Gemini API key", sheet()!));
    expect(sheet()?.getAttribute("aria-label")).toBe("Add a Gemini API key");
    const [nameInput, keyInput] = [...sheet()!.querySelectorAll<HTMLInputElement>("input")];
    expect(keyInput!.type).toBe("password");
    expect(keyInput!.getAttribute("aria-label")).toBe("Gemini API key");
    expect([...sheet()!.querySelectorAll('[role="radiogroup"] [role="radio"]')].map((choice) => choice.textContent)).toEqual(["Free tier only", "Paid use OK"]);
    await type(nameInput!, "Studio");
    await type(keyInput!, " AIzaFixtureKeyFixtureKey0123 ");
    expect(button("Continue", sheet()!)!.disabled).toBe(true);
    await click(keyUse("paid"));
    expect(keyUse("paid").getAttribute("aria-checked")).toBe("true");
    expect(keyUse("free").getAttribute("aria-checked")).toBe("false");
    expect(button("Continue", sheet()!)!.disabled).toBe(false);

    fixture.api.mockResolvedValueOnce({ instanceId: "gemini-1", instances: [...fixture.state.instances, geminiKeyAccount("gemini-1", "Studio")] });
    await click(button("Continue", sheet()!));
    expect(fixture.api).toHaveBeenCalledWith("/api/instances/gemini-accounts", { method: "POST", body: JSON.stringify({ displayName: "Studio", apiKey: "AIzaFixtureKeyFixtureKey0123", use: "paid" }) });
    expect(sheet()).toBeNull();
    expect(fixture.signIns).toEqual([]);
    expect(ids()).toContain("gemini-1");
    expect(stateOf("gemini-1")).toBe("Signed in");
  });

  it("keeps the Gemini key step open with the server's refusal", async () => {
    await click(button("Add account"));
    await click(button("Gemini API key", sheet()!));
    const [nameInput, keyInput] = [...sheet()!.querySelectorAll<HTMLInputElement>("input")];
    await type(nameInput!, "Studio");
    await type(keyInput!, "short");
    await click(keyUse("free"));
    fixture.api.mockRejectedValueOnce(new Error("Enter an account name, a Gemini API key, and whether it is free tier or allowed paid use."));
    await click(button("Continue", sheet()!));
    expect(fixture.api).toHaveBeenCalledWith("/api/instances/gemini-accounts", { method: "POST", body: JSON.stringify({ displayName: "Studio", apiKey: "short", use: "free" }) });
    expect(sheet()?.getAttribute("aria-label")).toBe("Add a Gemini API key");
    expect(sheet()!.querySelector('[role="alert"]')?.textContent).toContain("Gemini API key");
  });

  it("signs an installed Antigravity account in with Google and the pasted page address, never ChatGPT's sign-in", async () => {
    const opened = vi.spyOn(window, "open").mockImplementation(() => null);
    await click(button("Add account"));
    await click(button("Antigravity", sheet()!));
    expect(sheet()?.getAttribute("aria-label")).toBe("Name this Antigravity account");
    await type(sheet()!.querySelector<HTMLInputElement>("input")!, "School");
    fixture.api.mockResolvedValueOnce({ instanceId: "antigravity-1", instances: [...fixture.state.instances, antigravityAccount("antigravity-1", "School", { authenticated: false })] });
    await click(button("Continue", sheet()!));
    expect(fixture.api).toHaveBeenCalledWith("/api/instances/antigravity-accounts", { method: "POST", body: JSON.stringify({ displayName: "School" }) });
    expect(sheet()?.getAttribute("aria-label")).toBe("Sign in to School");
    expect(fixture.signIns).toEqual([]);
    expect(sheet()!.querySelector("[data-chatgpt-plan-sign-in], [data-device-sign-in]")).toBeNull();
    expect(sheet()!.querySelector('[data-google-sign-in="antigravityAgent"]')).not.toBeNull();

    const google = "https://accounts.google.com/o/oauth2/v2/auth?client_id=fixture&redirect_uri=http%3A%2F%2Flocalhost%3A51121";
    fixture.api.mockResolvedValueOnce({ auth: { phase: "waiting", flowId: "flow-1", authorizationUrl: google, expiresAt: null } });
    await click(button("Sign in with Google", sheet()!));
    expect(fixture.api).toHaveBeenCalledWith("/api/instances/antigravity-1/auth/start", { method: "POST" });
    expect(opened).toHaveBeenCalledWith(google, "_blank", "noopener,noreferrer");

    const landed = "http://localhost:51121/oauth-callback?state=fixture&code=4%2Ffixture";
    await type(sheet()!.querySelector<HTMLInputElement>('input[placeholder^="http://127.0.0.1"]')!, landed);
    fixture.api.mockResolvedValueOnce({ ok: true });
    await click(button("Send redirect to server", sheet()!));
    expect(fixture.api).toHaveBeenCalledWith("/api/instances/antigravity-1/auth/complete", { method: "POST", body: JSON.stringify({ flowId: "flow-1", callbackUrl: landed }) });
    expect(fixture.refreshModels).toHaveBeenCalledWith("antigravity-1");

    await act(async () => publish({ instances: signedInAs("antigravity-1", "school@example.test") }));
    await settle();
    expect(sheet()).toBeNull();
    expect(line("antigravity-1")).toBe("school@example.test");
    expect(fixture.signIns).toEqual([]);
    opened.mockRestore();
  });
});

describe("reordering accounts", () => {
  let carryOn: ReturnType<typeof useCarryOn>;
  function Probe() {
    carryOn = useCarryOn();
    return null;
  }
  const reordered = { claudeAgent: ["claude-new", "claude-work", "claude"], codex: ["chatgpt"] };

  beforeEach(async () => {
    await act(async () => publish({ instances: [...fixture.state.instances, claude("claude-new", "New")] }));
    await act(async () => root.render(createElement(Probe)));
  });

  it("shows the new order at once, keeps a hidden account in its place, and takes the server's config", async () => {
    let answer!: (config: unknown) => void;
    fixture.api.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    await act(async () => { void carryOn.reorder(["claude-new", "claude", "chatgpt"]); });
    expect(fixture.state.config.accountBattery!.order).toEqual(reordered);
    expect(fixture.api).toHaveBeenCalledWith("/api/config", { method: "PUT", body: JSON.stringify({ accountBattery: { enabled: false, auto: false, order: reordered, sequence: ["claude-new", "claude", "chatgpt", "claude-work"] } }) });
    expect(carryOn.saving).toBe(true);
    const saved = { accountBattery: { enabled: false, order: reordered, resting: {} } };
    await act(async () => answer(saved));
    await settle();
    expect(fixture.state.config).toEqual(saved);
    expect(carryOn.saving).toBe(false);
  });

  it("puts the old order back and says why when it could not be saved", async () => {
    const before = fixture.state.config;
    fixture.api.mockRejectedValueOnce(new Error("Could not reach this server."));
    await act(async () => { await carryOn.reorder(["claude-new", "claude", "chatgpt"]); });
    await settle();
    expect(fixture.state.config).toEqual(before);
    expect(carryOn.error).toBe("Could not reach this server.");
  });

  it("locks ordering only while automatic management is enabled", async () => {
    await act(async () => publish({ config: { accountBattery: { ...fixture.state.config.accountBattery!, enabled: true, auto: true } } }));
    expect(carryOn.canReorder).toBe(false);
    await act(async () => carryOn.reorder(["chatgpt", "claude"]));
    expect(fixture.api).not.toHaveBeenCalled();
    await act(async () => publish({ config: { accountBattery: { ...fixture.state.config.accountBattery!, enabled: false } } }));
    expect(carryOn.canReorder).toBe(true);
  });

  it("can reorder only once the server has said how accounts carry on", async () => {
    expect(carryOn.canReorder).toBe(true);
    await act(async () => publish({ config: {} }));
    expect(carryOn.canReorder).toBe(false);
    await act(async () => { await carryOn.reorder(["claude-new", "claude", "chatgpt"]); });
    expect(fixture.api).not.toHaveBeenCalled();
  });
});

describe("moving an account in Settings", () => {
  const grip = (instanceId: string) => row(instanceId)?.querySelector<HTMLButtonElement>("[data-account-grip]") ?? null;
  const saved = (claudeAgent: string[]) => ["/api/config", { method: "PUT", body: JSON.stringify({ accountBattery: { enabled: false, auto: false, order: { claudeAgent, codex: ["chatgpt"] }, sequence: [...claudeAgent, "chatgpt"] } }) }];
  const answer = (claudeAgent: string[]) => ({ accountBattery: { enabled: false, order: { claudeAgent, codex: ["chatgpt"] }, resting: {} } });
  const drag = async (element: Element, kind: "dragstart" | "dragover" | "drop" | "dragend", transfer: DataTransfer) => {
    const event = new Event(kind, { bubbles: true, cancelable: true });
    Object.defineProperty(event, "dataTransfer", { value: transfer });
    await act(async () => { element.dispatchEvent(event); });
  };

  it("moves an account with its handle and preserves keyboard focus", async () => {
    fixture.api.mockResolvedValueOnce(answer(["claude-work", "claude"]));
    const handle = grip("claude")!;
    expect(handle.getAttribute("aria-label")).toBe("Move Personal");
    expect(handle.getAttribute("title")).toBe("Drag to reorder");
    expect(grip("chatgpt")).not.toBeNull();
    handle.focus();
    await press(handle, "ArrowUp");
    expect(fixture.api).not.toHaveBeenCalled();
    await press(handle, "ArrowDown");
    expect(fixture.api).toHaveBeenCalledWith(...saved(["claude-work", "claude"]));
    expect(ids()).toEqual(["claude-work", "claude", "chatgpt"]);
    expect(document.activeElement).toBe(handle);
    await press(grip("chatgpt")!, "ArrowDown");
    expect(fixture.api).toHaveBeenCalledTimes(1);
    expect(ids()).toEqual(["claude-work", "claude", "chatgpt"]);
  });

  it("drags an account onto another of its engine, shows the order at once, and saves it on the drop", async () => {
    fixture.api.mockResolvedValueOnce(answer(["claude-work", "claude"]));
    expect(row("claude")!.getAttribute("draggable")).toBe("true");
    expect(row("chatgpt")!.getAttribute("draggable")).toBe("true");
    const transfer = new DataTransfer();
    await drag(row("claude-work")!, "dragstart", transfer);
    await drag(row("chatgpt")!, "dragover", transfer);
    expect(ids()).toEqual(["claude", "chatgpt", "claude-work"]);
    await drag(row("claude")!, "dragover", transfer);
    expect(ids()).toEqual(["claude-work", "claude", "chatgpt"]);
    expect(fixture.api).not.toHaveBeenCalled();
    await drag(row("claude")!, "drop", transfer);
    await drag(row("claude-work")!, "dragend", transfer);
    await settle();
    expect(fixture.api).toHaveBeenCalledTimes(1);
    expect(fixture.api).toHaveBeenCalledWith(...saved(["claude-work", "claude"]));
    expect(ids()).toEqual(["claude-work", "claude", "chatgpt"]);
  });

  it("holds a row still while its name is being edited, so dragging text in the field moves nothing", async () => {
    await click(row("claude")!.querySelector<HTMLButtonElement>('[aria-label="Rename Personal"]'));
    const input = row("claude")!.querySelector("input")!;
    expect(row("claude")!.getAttribute("draggable")).toBeNull();
    const transfer = new DataTransfer();
    await drag(input, "dragstart", transfer);
    await drag(row("claude-work")!, "dragover", transfer);
    expect(transfer.getData("application/x-laterdog-account")).toBe("");
    expect(ids()).toEqual(["claude", "claude-work", "chatgpt"]);
  });

  it("offers no handle or drag until the server has said how accounts carry on", async () => {
    await act(async () => publish({ config: {} }));
    expect(document.body.querySelector("[data-account-grip]")).toBeNull();
    expect(document.body.querySelector("[data-account][draggable]")).toBeNull();
  });
});
