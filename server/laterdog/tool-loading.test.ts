import { describe, expect, it } from "vitest";

import { availableTools, type CatalogProfile } from "../drivers/agents-catalog.ts";
import { WATCHER_OPTIONS_CARD_BOT_ID } from "../../shared/options-card.ts";
import { GOOGLE_PROMPT } from "./google.ts";
import {
  AGENTS_DEFER_RARE_ENV,
  ALWAYS_LOAD_META,
  CORE_AGENT_TOOLS,
  RARE_AGENT_TOOLS,
  agentsServerLaunch,
  withToolLoading,
} from "./tool-loading.ts";
import { deferRareToolsFor } from "./defer-by-model.ts";

const everything: CatalogProfile = {
  skillAuthoring: true, sharedComputers: true, voiceNotes: true, cloudHome: true, emailMe: true, phone: true,
  memoryEnabled: true, insideTask: false, poolFolder: true, swarm: true, taskTable: true, codeMap: true, botId: WATCHER_OPTIONS_CARD_BOT_ID,
};
const plain: CatalogProfile = { skillAuthoring: false, sharedComputers: false, voiceNotes: false, cloudHome: false, memoryEnabled: true, insideTask: true, botId: "b" };

describe("tool loading", () => {
  it("puts every later.dog tool in exactly one group and names no tool that does not exist", () => {
    const names = availableTools(everything).map((tool) => tool.name);
    const grouped = [...CORE_AGENT_TOOLS, ...RARE_AGENT_TOOLS];
    expect(new Set(grouped).size).toBe(grouped.length);
    expect([...names].sort()).toEqual([...grouped].sort());
  });

  it("changes nothing when off", () => {
    const tools = availableTools(everything);
    expect(withToolLoading(tools, {})).toEqual(tools);
    const server = { command: "node", args: ["proxy.js"], env: { LATERDOG_BOT_ID: "b" } };
    expect(agentsServerLaunch(server, false)).toEqual({ ...server, alwaysLoad: true });
  });

  it("marks only the rare tools for loading on demand, the same way every turn", () => {
    const env = { [AGENTS_DEFER_RARE_ENV]: "1" };
    for (const profile of [everything, plain]) {
      const tools = availableTools(profile);
      const first = withToolLoading(tools, env);
      expect(JSON.stringify(withToolLoading(availableTools(profile), env))).toBe(JSON.stringify(first));
      for (const tool of first) {
        const meta = (tool as { _meta?: Record<string, unknown> })._meta;
        if (RARE_AGENT_TOOLS.includes(tool.name)) expect(meta).toEqual({ [ALWAYS_LOAD_META]: false });
        else expect(tool).toEqual(tools.find((original) => original.name === tool.name));
      }
    }
    expect(agentsServerLaunch({ command: "node", args: [], env: { A: "1" } }, true)).toEqual({
      command: "node", args: [], env: { A: "1", [AGENTS_DEFER_RARE_ENV]: "1" }, alwaysLoad: true,
    });
  });

  it("loads the swarm tool up front for a dog that has it, and mounts none for a dog that does not", () => {
    const env = { [AGENTS_DEFER_RARE_ENV]: "1" };
    const swarm = withToolLoading(availableTools(everything), env).find((tool) => tool.name === "start_swarm");
    expect(swarm).toBeDefined();
    expect(swarm).not.toHaveProperty("_meta");
    expect(withToolLoading(availableTools({ ...everything, swarm: false }), env).map((tool) => tool.name)).not.toContain("start_swarm");
  });

  it("keeps the rule against opening Google's consent page in what every dog always sees, with the setting on or off", () => {
    const rule = "never open that page in your own browser";
    expect(GOOGLE_PROMPT).toContain(rule);
    for (const setting of ["0", "1"]) {
      const launch = agentsServerLaunch({ command: "node", args: [], env: {} }, deferRareToolsFor({ model: "claude-opus-5-5", customEndpoint: false }, { LATERDOG_DEFER_RARE_TOOLS: setting }));
      const loaded = withToolLoading(availableTools(everything), launch.env)
        .filter((tool) => (tool as { _meta?: Record<string, unknown> })._meta?.[ALWAYS_LOAD_META] !== false);
      const connect = loaded.find((tool) => tool.name === "connect_google");
      expect([setting, Boolean(connect)]).toEqual([setting, setting === "0"]);
      expect([setting, GOOGLE_PROMPT + loaded.map((tool) => tool.description).join(" ")]).toEqual([setting, expect.stringContaining(rule)]);
    }
  });
});
