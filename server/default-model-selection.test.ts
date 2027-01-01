import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import type { ModelCatalog, ModelSelection, ProviderSnapshot } from "./contracts.ts";
import { selectDefaultModelSelection, withNewBotEffort, type SelectableInstance } from "./default-model-selection.ts";
import { ManagedDesktopPolicy } from "./managed-policy.ts";

const codex = {
  instanceId: "codex",
  driverKind: "codex",
  snapshot: { state: "available", authenticated: true } satisfies ProviderSnapshot,
  models: {
    default: "codex-default",
    options: [{ id: "codex-default", label: "Default" }, { id: "selected-model", label: "Selected" }],
  } satisfies ModelCatalog,
  capabilities: { effortLevels: ["low", "high"] as const },
};
const claude = {
  instanceId: "claude",
  driverKind: "claudeAgent",
  snapshot: { state: "available", authenticated: true } satisfies ProviderSnapshot,
  models: { default: "claude-default", options: [{ id: "claude-default", label: "Claude" }] },
};

describe("new bot default model selection", () => {
  it("accepts a configured API-key provider", () => {
    const instance = { ...codex, instanceId: "mistral", driverKind: "mistral", access: "api" as const };
    const preferred = { instanceId: "mistral", model: "selected-model" };
    expect(selectDefaultModelSelection([instance], preferred)).toEqual(preferred);
  });
  it("preserves an intentional variant for ACP validation, including variants absent from the preview catalog", () => {
    const preferred = { instanceId: "codex", model: "selected-model", variant: "default" };
    expect(selectDefaultModelSelection([{ ...codex, capabilities: { modelVariants: true } }], preferred))
      .toEqual(preferred);
    expect(selectDefaultModelSelection([codex], preferred)).toEqual({ instanceId: "", model: "" });
    expect(preferred.variant).toBe("default");
  });
  it.each(["low", "high"] as const)("honors the configured provider, model, and supported %s effort ahead of the Claude preference", (effort) => {
    const preferred = { instanceId: "codex", model: "selected-model", effort };
    const selection = selectDefaultModelSelection([claude, codex], preferred);
    expect(selection).toEqual(preferred);
    expect(selection).not.toBe(preferred);
  });

  it.each([
    { label: "missing capabilities", capabilities: undefined },
    { label: "no effort control", capabilities: {} },
    { label: "empty effort list", capabilities: { effortLevels: [] } },
    { label: "changed effort support", capabilities: { effortLevels: ["low"] as const } },
  ])("omits stale effort for $label without changing the provider, model, or saved preference", ({ capabilities }) => {
    const preferred = { instanceId: "codex", model: "selected-model", effort: "high" as const };
    const selection = selectDefaultModelSelection([
      { ...claude, capabilities: { effortLevels: ["high"] } },
      { ...codex, capabilities },
    ], preferred);
    expect(selection).toEqual({ instanceId: "codex", model: "selected-model" });
    expect(selection).not.toHaveProperty("effort");
    expect(preferred.effort).toBe("high");
  });

  it("steps a saved level down to what the chosen model offers", () => {
    const levels = ["low", "medium", "high", "xhigh", "max", "ultra"] as const;
    const models = { default: "luna", options: [{ id: "luna", label: "Luna", effortLevels: ["low", "medium", "high", "xhigh", "max"] as const }] };
    const engine = { ...codex, models, capabilities: { effortLevels: levels } };
    expect(selectDefaultModelSelection([engine], { instanceId: "codex", model: "luna", effort: "ultra" }))
      .toEqual({ instanceId: "codex", model: "luna", effort: "max" });
    const quiet = { ...engine, models: { default: "luna", options: [{ id: "luna", label: "Luna", effortLevels: [] }] } };
    expect(selectDefaultModelSelection([quiet], { instanceId: "codex", model: "luna", effort: "high" }))
      .toEqual({ instanceId: "codex", model: "luna" });
  });

  it("accepts the provider default even when it is not repeated in its options", () => {
    expect(selectDefaultModelSelection(
      [{ ...codex, models: { default: "codex-default", options: [] } }],
      { instanceId: "codex", model: "codex-default" },
    )).toEqual({ instanceId: "codex", model: "codex-default" });
  });

  it.each([
    { label: "missing provider", instances: [claude] },
    { label: "unavailable provider", instances: [claude, { ...codex, snapshot: { state: "unavailable" as const } }] },
    { label: "signed-out provider", instances: [claude, { ...codex, snapshot: { state: "available" as const, authenticated: false } }] },
    { label: "removed model", instances: [claude, { ...codex, models: { default: "new-model", options: [] } }] },
  ])("returns setup for a saved $label without changing provider", ({ instances }) => {
    expect(selectDefaultModelSelection(instances, { instanceId: "codex", model: "selected-model" }))
      .toEqual({ instanceId: "", model: "" });
  });

  it("keeps the existing Claude preference when no default was saved", () => {
    expect(selectDefaultModelSelection([codex, claude])).toEqual({ instanceId: "claude", model: "claude-default" });
    expect(selectDefaultModelSelection([codex])).toEqual({ instanceId: "codex", model: "codex-default" });
    expect(selectDefaultModelSelection([])).toEqual({ instanceId: "", model: "" });
  });

  it("prefers an engine that can run a turn now over a signed-out Claude", () => {
    const signedOut = { ...claude, snapshot: { state: "available", authenticated: false } satisfies ProviderSnapshot };
    expect(selectDefaultModelSelection([signedOut, codex])).toEqual({ instanceId: "codex", model: "codex-default" });
    expect(selectDefaultModelSelection([codex, signedOut])).toEqual({ instanceId: "codex", model: "codex-default" });
    const codexOut = { ...codex, snapshot: { state: "available", authenticated: false } satisfies ProviderSnapshot };
    expect(selectDefaultModelSelection([codexOut, signedOut])).toEqual({ instanceId: "claude", model: "claude-default" });
    const custom = { ...codexOut, instanceId: "router", access: "custom" as const };
    expect(selectDefaultModelSelection([signedOut, custom])).toEqual({ instanceId: "router", model: "codex-default" });
  });
});

describe("new bot default model selection while enrolled in an organisation", () => {
  const signedOut = { ...claude, instanceId: "personal-claude", snapshot: { state: "available", authenticated: false } satisfies ProviderSnapshot };
  const companyClaude = { ...claude, instanceId: "company.fixture.anthropic", models: { default: "company-claude", options: [{ id: "company-claude", label: "Company" }] } };
  const companyRouter = {
    instanceId: "company.fixture.openrouter", driverKind: "openai-compat",
    snapshot: { state: "available", authenticated: true } satisfies ProviderSnapshot,
    models: { default: "company/router", options: [{ id: "company/router", label: "Router" }] },
  };
  const company = (instanceId: string) => instanceId.startsWith("company.");

  it("picks a Company model that can run over an installed but signed-out personal Claude", () => {
    expect(selectDefaultModelSelection([signedOut, companyClaude], undefined, { company }))
      .toEqual({ instanceId: "company.fixture.anthropic", model: "company-claude" });
    expect(selectDefaultModelSelection([signedOut, companyRouter, companyClaude], undefined, { company }))
      .toEqual({ instanceId: "company.fixture.anthropic", model: "company-claude" });
    expect(selectDefaultModelSelection([signedOut, companyRouter], undefined, { company }))
      .toEqual({ instanceId: "company.fixture.openrouter", model: "company/router" });
  });

  it("keeps a signed-in personal engine, so billing stays the person's choice", () => {
    expect(selectDefaultModelSelection([companyClaude, claude], undefined, { company }))
      .toEqual({ instanceId: "claude", model: "claude-default" });
    expect(selectDefaultModelSelection([signedOut, companyClaude, codex], undefined, { company }))
      .toEqual({ instanceId: "codex", model: "codex-default" });
  });

  it("falls back to today's choice when nothing can run yet", () => {
    const companyMissingCli = { ...companyClaude, snapshot: { state: "unavailable", reason: "claude CLI not found" } satisfies ProviderSnapshot };
    expect(selectDefaultModelSelection([signedOut, companyMissingCli], undefined, { company }))
      .toEqual({ instanceId: "personal-claude", model: "claude-default" });
  });

  it("is the same choice as without an enrolment when no Company model exists", () => {
    for (const instances of [[signedOut, codex], [codex, signedOut], [codex], [signedOut], []]) {
      expect(selectDefaultModelSelection(instances, undefined, {})).toEqual(selectDefaultModelSelection(instances));
      expect(selectDefaultModelSelection(instances, undefined, { company, refusal: () => undefined })).toEqual(selectDefaultModelSelection(instances));
    }
    expect(selectDefaultModelSelection([codex, signedOut], undefined, { company })).toEqual({ instanceId: "codex", model: "codex-default" });
  });

  it("never picks an engine the organisation's policy refuses", () => {
    const companyOnly = (instance: { instanceId: string }) => company(instance.instanceId) ? undefined : "Fixture Company allows only company models on this computer.";
    expect(selectDefaultModelSelection([claude, codex, companyRouter], undefined, { company, refusal: companyOnly }))
      .toEqual({ instanceId: "company.fixture.openrouter", model: "company/router" });
    expect(selectDefaultModelSelection([claude, codex], undefined, { company, refusal: companyOnly }))
      .toEqual({ instanceId: "", model: "" });
    const noClaude = (instance: { driverKind: string }) => instance.driverKind === "claudeAgent" ? "Fixture Company does not allow the Claude engine on this computer." : undefined;
    expect(selectDefaultModelSelection([claude, companyClaude, companyRouter], undefined, { company, refusal: noClaude }))
      .toEqual({ instanceId: "company.fixture.openrouter", model: "company/router" });
    expect(selectDefaultModelSelection([claude, companyRouter], { instanceId: "claude", model: "claude-default" }, { company, refusal: companyOnly }))
      .toEqual({ instanceId: "", model: "" });
  });
});

describe("new bot default model selection wiring in index.ts", () => {
  const source = readFileSync(new URL("./index.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const extract = (signature: string) => {
    const start = source.indexOf(`\n${signature}`), end = source.indexOf("\n}\n", start);
    expect(start).toBeGreaterThan(0); expect(end).toBeGreaterThan(start);
    return source.slice(start + 1, end + 2);
  };
  const code = ts.transpileModule(`${extract("function policyModelRefusal(")}\n${extract("async function defaultSelection(")}`,
    { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText;
  const companyRouter = {
    instanceId: "company.fixture.openrouter", driverKind: "openai-compat",
    snapshot: { state: "available", authenticated: true } satisfies ProviderSnapshot,
    models: { default: "company/router", options: [{ id: "company/router", label: "Router" }] },
  };
  const companyClaude = { ...claude, instanceId: "company.fixture.anthropic", models: { default: "company-claude", options: [{ id: "company-claude", label: "Company" }] } };
  const signedOut = { ...claude, snapshot: { state: "available", authenticated: false } satisfies ProviderSnapshot };
  function server(instances: unknown[], { enrolled = false, companyModelsOnly = false, saved, freeWithdrawn = false }: { enrolled?: boolean; companyModelsOnly?: boolean; saved?: ModelSelection; freeWithdrawn?: boolean } = {}) {
    const managedPolicy = new ManagedDesktopPolicy();
    if (companyModelsOnly) managedPolicy.apply({ organizationId: "11111111-1111-4111-8111-111111111111", organizationName: "Fixture Company", expiresAt: Date.now() + 60_000,
      version: 1, companyModelsOnly: true, allowedEngines: "all", mcp: { allowCustom: true, allowlist: [] },
      computers: { thisComputer: true, localVm: true, box: true, vps: true }, remoteAccess: true });
    const managedDesktop = { owns: (instanceId: string) => enrolled && instanceId.startsWith("company.") };
    const defaultSelection = new Function("hostedModels", "cfg", "registry", "managedDesktop", "managedPolicy", "BUILT_IN_DRIVERS", "selectDefaultModelSelection", "includedAiWithheld", "INCLUDED_AI_INSTANCES",
      `${code}; return defaultSelection;`)(undefined, { defaultModelSelection: saved }, { describe: async () => instances }, managedDesktop, managedPolicy,
      [{ driverKind: "claudeAgent", metadata: { displayName: "Claude" } }], selectDefaultModelSelection, () => freeWithdrawn, ["laterdogAi"]) as (saved?: ModelSelection | null) => Promise<ModelSelection>;
    return { defaultSelection, close: () => managedPolicy.close() };
  }

  it("passes the enrolment into the choice, and is the plain choice without one", async () => {
    const notEnrolled = server([signedOut, companyClaude]);
    await expect(notEnrolled.defaultSelection()).resolves.toEqual({ instanceId: "company.fixture.anthropic", model: "company-claude" });
    const nothingReady = server([signedOut]);
    await expect(nothingReady.defaultSelection()).resolves.toEqual({ instanceId: "claude", model: "claude-default" });
    const enrolled = server([signedOut, companyClaude], { enrolled: true });
    await expect(enrolled.defaultSelection()).resolves.toEqual({ instanceId: "company.fixture.anthropic", model: "company-claude" });
  });

  it("leaves the saved default out only when asked, for a bot moved off a removed engine", async () => {
    const saved = server([claude, codex], { saved: { instanceId: "computer", model: "claude-fable-5" } });
    await expect(saved.defaultSelection()).resolves.toEqual({ instanceId: "", model: "" });
    await expect(saved.defaultSelection(null)).resolves.toEqual({ instanceId: "claude", model: "claude-default" });
    saved.close();
  });

  it("passes over a saved free model once later.dog has withdrawn it, and keeps any other saved choice", async () => {
    const free = { instanceId: "laterdogAi", model: "kimi-k2.6" };
    const withdrawn = server([claude, codex], { saved: free, freeWithdrawn: true });
    await expect(withdrawn.defaultSelection()).resolves.toEqual({ instanceId: "claude", model: "claude-default" });
    const offered = server([claude, codex], { saved: free });
    await expect(offered.defaultSelection()).resolves.toEqual({ instanceId: "", model: "" });
    const own = server([claude, codex], { saved: { instanceId: "codex", model: "codex-default" }, freeWithdrawn: true });
    await expect(own.defaultSelection()).resolves.toEqual({ instanceId: "codex", model: "codex-default" });
    withdrawn.close(); offered.close(); own.close();
  });

  it("passes the organisation's policy into the choice", async () => {
    const policy = server([claude, companyRouter], { enrolled: true, companyModelsOnly: true });
    await expect(policy.defaultSelection()).resolves.toEqual({ instanceId: "company.fixture.openrouter", model: "company/router" });
    const saved = server([claude, companyRouter], { enrolled: true, companyModelsOnly: true, saved: { instanceId: "claude", model: "claude-default" } });
    await expect(saved.defaultSelection()).resolves.toEqual({ instanceId: "", model: "" });
    policy.close(); saved.close();
  });
});

describe("new bot effort default", () => {
  const selection: ModelSelection = { instanceId: "codex", model: "codex-default" };

  it("adds the workspace effort when the engine offers it", () => {
    expect(withNewBotEffort(selection, "high", ["low", "high"])).toEqual({ ...selection, effort: "high" });
  });

  it("keeps the caller's explicit effort or model variant", () => {
    expect(withNewBotEffort({ ...selection, effort: "low" }, "high", ["low", "high"])).toEqual({ ...selection, effort: "low" });
    const variant = { instanceId: "opencodeGo", model: "provider/model", variant: "minimal" };
    expect(withNewBotEffort(variant, "high", ["high"])).toEqual(variant);
  });

  it("sends no level when none is configured or the engine does not offer it", () => {
    expect(withNewBotEffort(selection, undefined, ["high"])).toEqual(selection);
    expect(withNewBotEffort(selection, "max", ["low", "high"])).toEqual(selection);
    expect(withNewBotEffort(selection, "high", undefined)).toEqual(selection);
  });
});

describe("skipping already-resting accounts for new bots", () => {
  const claudeTwo: SelectableInstance = {
    ...claude,
    instanceId: "claude-two",
    models: { default: "claude-default", options: [{ id: "claude-default", label: "Claude" }, { id: "claude-alt", label: "Alt" }] },
  };

  it("skips a resting first Claude account in favor of a ready same-driver account, then another ready engine", () => {
    const restingOne = (instance: SelectableInstance) => instance.instanceId === "claude";
    expect(selectDefaultModelSelection([claude, claudeTwo, codex], undefined, { resting: restingOne }))
      .toEqual({ instanceId: "claude-two", model: "claude-default" });

    const allClaudeResting = (instance: SelectableInstance) => instance.driverKind === "claudeAgent";
    expect(selectDefaultModelSelection([claude, claudeTwo, codex], undefined, { resting: allClaudeResting }))
      .toEqual({ instanceId: "codex", model: "codex-default" });

    const allResting = () => true;
    expect(selectDefaultModelSelection([claude, codex], undefined, { resting: allResting }))
      .toEqual({ instanceId: "claude", model: "claude-default" });
  });

  it("skips a resting preferred default selection to a non-resting same-driver account or another ready engine", () => {
    const preferred: ModelSelection = { instanceId: "claude", model: "claude-alt" };
    const claudeWithAlt: SelectableInstance = { ...claude, models: claudeTwo.models };
    expect(selectDefaultModelSelection([claudeWithAlt, claudeTwo, codex], preferred, {
      resting: (instance) => instance.instanceId === "claude",
    })).toEqual({ instanceId: "claude-two", model: "claude-alt" });

    expect(selectDefaultModelSelection([claudeWithAlt, claudeTwo, codex], preferred, {
      resting: (instance) => instance.driverKind === "claudeAgent",
    })).toEqual({ instanceId: "codex", model: "codex-default" });

    expect(selectDefaultModelSelection([claudeWithAlt, codex], preferred, { resting: () => true }))
      .toEqual(preferred);
  });
});
