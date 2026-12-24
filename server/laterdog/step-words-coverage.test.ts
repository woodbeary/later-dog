import { describe, expect, it } from "vitest";
import { availableTools, type CatalogProfile } from "../drivers/agents-catalog.ts";
import { CLOUD_COMPUTER_TOOLS } from "../cloud-computer-tools.ts";
import { WATCHER_OPTIONS_CARD_BOT_ID } from "../../shared/options-card.ts";
import { stepLabel } from "../../shared/step-words.ts";
import { DESKTOP_TOOLS } from "./desktop-tree.ts";
import { MCP_TOOLS } from "./mcp.ts";
import { PAGE_TOOLS } from "./page-tools.ts";
import { stepOnMac, stepOutcome } from "./step-subject.ts";

const everything: CatalogProfile = {
  skillAuthoring: true, sharedComputers: true, voiceNotes: true, cloudHome: true, emailMe: true, phone: true,
  memoryEnabled: true, insideTask: false, swarm: true, poolFolder: true, taskTable: true, codeMap: true, botId: WATCHER_OPTIONS_CARD_BOT_ID,
};

const names = new Set([
  ...availableTools(everything), ...availableTools({ ...everything, cloudHome: false }),
  ...CLOUD_COMPUTER_TOOLS, ...PAGE_TOOLS, ...DESKTOP_TOOLS, ...MCP_TOOLS,
].map(tool => tool.name));

describe("every tool a dog can call", () => {
  it("is a long list, so a tool cannot slip by unseen", () => {
    expect(names.size).toBeGreaterThan(80);
  });

  it.each([...names].sort())("says what %s did in words of its own once it finishes", name => {
    expect(stepLabel({ outcome: stepOutcome(name, {}), state: "done", tool: name, onMac: stepOnMac(name, {}) })).not.toBe("Used a tool");
  });
});
