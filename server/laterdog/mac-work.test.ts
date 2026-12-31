import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createMacWork, macProgram, MAC_PROGRAMS, MAC_WORK_KEEP } from "./mac-work.ts";

const folders: string[] = [];
const file = () => {
  const folder = mkdtempSync(join(tmpdir(), "mac-work-"));
  folders.push(folder);
  return join(folder, "mac-work.jsonl");
};
afterEach(() => { for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true }); });

describe("the record of work on the Mac", () => {
  it("records only names from its fixed list, whatever the command line holds", () => {
    const secret = "ghp_1234567890abcdefghijklmnopqrstuvwxyz";
    const hostile = [
      secret,
      `${secret} --flag`,
      "sk-live-abcdefghijklmnop123456 run",
      "hunter2horse",
      '"/Users/jane/Secret Project/run" now',
      "'/Users/jane/My Clients/acme-payroll.sh'",
      `TOKEN="a b ${secret}" /Users/jane/acme-tool`,
      "PASSWORD=hunter2horse acme-client --x",
      "A=\"x \\\" hunter2horse\" acme-payroll",
      `export KEY='${secret}'; hunter2horse`,
      "$(cat ~/.ssh/id_ed25519) hunter2horse",
      "`security find-generic-password -w` hunter2horse",
      `TOKEN=$(cat /Users/jane/token) acme-payroll`,
      `python3 - <<'EOF'\n${secret}\nEOF`,
      "cat <<EOF > /tmp/acme\nhunter2horse\nEOF",
      "# hunter2horse\n\n./acme-payroll.py",
      'cd "/Users/jane/Secret Project" &&\n hunter2horse.sh',
      "hunter2horse\\\n  --x",
      "(hunter2horse)",
      "{ hunter2horse; }",
    ];
    const path = file();
    const work = createMacWork({ file: path });
    for (const command of hostile) {
      const program = macProgram(command);
      expect(program === "other" || MAC_PROGRAMS.has(program), `${command} -> ${program}`).toBe(true);
      work.add({ dog: "Desk", program, long: true });
      work.add({ dog: "Desk", program: command, long: true });
    }
    expect(readFileSync(path, "utf8")).not.toMatch(/ghp_|sk-live|hunter2|acme|jane|Secret|ssh|token/i);
  });

  it("drops anything unexpected from a saved file, and shows each person only their own Mac", () => {
    const path = file();
    const mine = "5b0f2c4e-7d1a-4e3b-9c8d-2a1b3c4d5e6f";
    const theirs = "6c1f2c4e-7d1a-4e3b-9c8d-2a1b3c4d5e6f";
    writeFileSync(path, `${JSON.stringify({ at: Date.now(), dog: "Desk", program: "/Users/jane/x", computer: mine, long: true, load: "hunter2", note: "hunter2" })}\n`);
    const work = createMacWork({ file: path });
    work.add({ dog: "Other", program: "pnpm", long: true, computer: theirs });
    expect(work.lastDay(new Set([mine]))).toEqual({ commands: 1, long: 1, sent_to_cloud: 0, ran_on_mac_anyway: 0, long_programs: { other: 1 }, by_dog: { Desk: { commands: 1, long: 1, sent_to_cloud: 0, ran_on_mac_anyway: 0 } } });
    expect(work.lastDay(new Set())).toBeNull();
  });

  it("names the program past folders, variables and wrappers", () => {
    expect(macProgram("cd '/Users/x/My Work' && NAME=\"a b c\" nice -n 10 /usr/local/bin/blender -b shot.blend")).toBe("blender");
    expect(macProgram("export A=1; B=$PWD ./run.sh --flag private-thing")).toBe("other");
    expect(macProgram("# look\notool -L /bin/ls | grep lib")).toBe("otool");
    expect(macProgram("$(cat file) && echo hi")).toBe("other");
  });

  it("skips command wrappers without storing their names or quoted content", () => {
    expect(macProgram("env AWS_PROFILE=sample nice -n 10 nohup time exec ./heavy.sh pnpm test")).toBe("pnpm");
    expect(macProgram("./heavy.sh")).toBe("other");
    expect(MAC_PROGRAMS.has("heavy.sh")).toBe(false);
    expect(macProgram("cd ~/repo && # wait\n CWD=sample /usr/bin/PYTHON3 -m pytest")).toBe("python3");
  });

  it("sums the last day by dog and survives a restart", () => {
    let clock = 100 * 24 * 60 * 60_000;
    const path = file();
    const work = createMacWork({ file: path, now: () => clock });
    expect(work.lastDay()).toBeNull();
    work.add({ dog: "Old", program: "ls" });
    clock += 25 * 60 * 60_000;
    work.add({ dog: "Desk", program: "pnpm", sentAway: true });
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
