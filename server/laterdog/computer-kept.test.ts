import { describe, expect, it } from "vitest";
import { CLOUD_COMPUTER_TOOLS } from "../cloud-computer-tools.ts";
import { availableTools } from "../drivers/agents-catalog.ts";
import { missingFileText } from "./attach-from-computer.ts";

const SENTENCE = "Keep what you need later in your home folder, your working folder or a project folder; when this computer restarts, sleeps or rests you, /tmp and other places may be cleared.";

describe("what a dog is told a cloud computer keeps", () => {
  const cloudHome = availableTools({ cloudHome: true, sharedComputers: true } as never);
  const named = (name: string) => cloudHome.find((tool) => tool.name === name)!;

  it("says it once on each tool that runs a command there", () => {
    const exec = CLOUD_COMPUTER_TOOLS.find((tool) => tool.name === "exec")!;
    for (const tool of [exec, named("run_on_computer")]) {
      expect(tool.description.split(SENTENCE), tool.name).toHaveLength(2);
    }
  });

  it("points attaching at the working folder and never at a folder that is cleared", () => {
    const attach = named("attach_file");
    for (const words of [attach.description, JSON.stringify(attach.inputSchema), missingFileText("/data/a.mp3", "cloud-computer")]) {
      expect(words).not.toContain("/tmp");
      expect(words).toContain("report.pdf");
    }
  });
});
