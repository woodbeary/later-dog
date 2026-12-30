import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createMacWork, macProgram, MAC_WORK_KEEP } from "./mac-work.ts";

const folders: string[] = [];
const file = () => {
  const folder = mkdtempSync(join(tmpdir(), "mac-work-"));
  folders.push(folder);
  return join(folder, "mac-work.jsonl");
};
afterEach(() => { for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true }); });

describe("the record of work on the Mac", () => {
  it("keeps only the program's name, never its folder, arguments or variables", () => {
    expect(macProgram("cd '/Users/x/My Work' && NAME=\"a b c\" nice -n 10 /usr/local/bin/blender -b shot.blend")).toBe("blender");
    expect(macProgram("export A=1; B=$PWD ./run.sh --flag private-thing")).toBe("run.sh");
    expect(macProgram("# look\notool -L /bin/ls | grep lib")).toBe("otool");
    expect(macProgram("$(cat file) && echo hi")).toBe("other");
  });

  it("sums the last day by dog and survives a restart", () => {
    let clock = 100 * 24 * 60 * 60_000;
    const path = file();
    const work = createMacWork({ file: path, now: () => clock });
    expect(work.lastDay()).toBeNull();
    work.add({ dog: "Old", program: "ls" });
    clock += 25 * 60 * 60_000;
    work.add({ dog: "Desk", program: "pnpm", sentAway: "build-or-test" });
    work.add({ dog: "Desk", program: "pnpm", long: true, anyway: true, load: 2.4 });
    work.add({ dog: "Speed", program: "blender", long: true, load: 3.1 });
    work.add({ dog: "Speed", program: "ls" });
    const day = createMacWork({ file: path, now: () => clock }).lastDay();
    expect(day).toEqual({
      commands: 3, long: 2, sent_to_cloud: 1, ran_on_mac_anyway: 1, peak_load_per_core: 3.1,
      long_programs: { pnpm: 1, blender: 1 },
      by_dog: {
        Desk: { commands: 1, long: 1, sent_to_cloud: 1, ran_on_mac_anyway: 1 },
        Speed: { commands: 2, long: 1, sent_to_cloud: 0, ran_on_mac_anyway: 0 },
      },
    });
  });

  it("stays a bounded file", () => {
    const path = file();
    const work = createMacWork({ file: path });
    for (let i = 0; i <= MAC_WORK_KEEP; i++) work.add({ dog: "A", program: "ls" });
    expect(readFileSync(path, "utf8").trim().split("\n")).toHaveLength(MAC_WORK_KEEP * 0.75);
  });
});
