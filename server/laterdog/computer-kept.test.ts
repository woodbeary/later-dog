import { describe, expect, it } from "vitest";
import { CLOUD_COMPUTER_TOOLS } from "../cloud-computer-tools.ts";
import { availableTools } from "../drivers/agents-catalog.ts";
import { missingFileText } from "./attach-from-computer.ts";
import { COMPUTER_KEPT_WORDS } from "./computer-kept.ts";
import { computerUpkeepScript } from "./computer-upkeep.ts";

const SENTENCE = "Keep what you need later in your home folder on this computer (except Downloads, where old files are deleted) or in a working or project folder later.dog gave you; old files in /tmp are deleted too, and other places may be cleared when this computer restarts, sleeps or rests you.";

describe("what a dog is told a cloud computer keeps", () => {
  const cloudHome = availableTools({ cloudHome: true, sharedComputers: true } as never);
  const named = (name: string) => cloudHome.find((tool) => tool.name === name)!;

  it("says it once on each tool that runs a command there", () => {
    const exec = CLOUD_COMPUTER_TOOLS.find((tool) => tool.name === "exec")!;
    for (const tool of [exec, named("run_on_computer")]) {
      expect(tool.description.split(SENTENCE), tool.name).toHaveLength(2);
    }
  });

  it("excepts the folder under home that the tidy-up deletes old files from", () => {
    const script = computerUpkeepScript(undefined, { home: "/home/dog", temp: "/scratch", cache: "/browser-cache" });
    const emptied = [...script.matchAll(/(\w+)=\/home\/dog\/(\w+);/g)].filter((found) => script.includes('find "$' + found[1] + '" ')).map((found) => found[2]!);
    expect(emptied).toEqual(["Downloads"]);
    for (const folder of emptied) expect(COMPUTER_KEPT_WORDS).toContain("except " + folder);
  });

  it("points attaching at the working folder and never at a folder that is cleared", () => {
    const attach = named("attach_file");
    for (const words of [attach.description, JSON.stringify(attach.inputSchema), missingFileText("/data/a.mp3", "cloud-computer")]) {
      expect(words).not.toContain("/tmp");
      expect(words).toContain("report.pdf");
    }
  });
});
