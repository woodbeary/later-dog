import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { boxTabsDog, boxTabsKey, runBesideScreen } from "./box-tabs.ts";

const DOG = "f76928b3-a72b-4e6f-989a-7c41e33b11fb";

it("names a dog's screen apart from any computer of its own", () => {
  expect(boxTabsDog(boxTabsKey(DOG))).toBe(DOG);
  for (const other of ["cmp_box0123456789abcdef", "bx_23456789", "personal-box", "screen:", "screen:../x"]) expect(boxTabsDog(other)).toBeNull();
});

it("looks at an open screen's browser from beside it, and leaves a closed one closed", async () => {
  const ran: string[] = [];
  const machine = (dog: string) => ({ box: { exec: async (command: string) => { ran.push(`${dog}\n${command}`); return { exitCode: 0, stdout: "[]", stderr: "" }; } } });
  expect(await runBesideScreen(DOG, "list-tabs", { isOpen: async () => false, machine })).toEqual({ ok: true, stdout: "" });
  expect(ran).toEqual([]);
  expect(await runBesideScreen(DOG, "list-tabs", { isOpen: async () => true, machine })).toEqual({ ok: true, stdout: "[]" });
  expect(ran).toHaveLength(1);
  expect(ran[0]).toContain("--user-data-dir=${HOME%/home}/chromium ");
  expect(ran[0]!.endsWith("\nlist-tabs")).toBe(true);
});

it("says so when the command could not run", async () => {
  const machine = () => ({ box: { exec: async () => ({ exitCode: null, stdout: "", stderr: "The personal box answered 503." }) } });
  expect(await runBesideScreen(DOG, "list-tabs", { isOpen: async () => true, machine })).toEqual({ ok: false, stdout: "" });
});

it("finds the dog's own browser by its profile, on the port it really listens on, and does nothing without one", async () => {
  const dir = mkdtempSync(join(tmpdir(), "laterdog-own-browser-"));
  const seenBy = async (processes: string[]) => {
    writeFileSync(join(dir, "ps"), `#!/bin/sh\ncat <<'PROCESSES'\n${processes.join("\n")}\nPROCESSES\n`, { mode: 0o755 });
    const machine = () => ({ box: { exec: async (command: string) => {
      const ran = spawnSync("bash", ["-c", command], { encoding: "utf8", env: { PATH: `${dir}:/usr/bin:/bin`, HOME: `/home/dog/box/${DOG}/home` } });
      return { exitCode: ran.status, stdout: ran.stdout, stderr: ran.stderr };
    } } });
    return runBesideScreen(DOG, 'echo "port $LATERDOG_PAGE_CDP_PORT"', { isOpen: async () => true, machine });
  };
  const browser = (profile: string, port: number, type = "") => `/usr/lib/chromium/chromium ${type}--remote-debugging-port=9339 --restore-last-session --user-data-dir=${profile} --start-maximized --remote-debugging-port=${port} --remote-debugging-address=127.0.0.1`;
  const own = `/home/dog/box/${DOG}/chromium`;
  try {
    expect(await seenBy(["bash -lc list", browser("/tmp/playwright-profile", 9222), browser(own, 9301), browser(own, 9301, "--type=zygote ")])).toEqual({ ok: true, stdout: "port 9301\n" });
    expect(await seenBy(["bash -lc list", browser("/tmp/playwright-profile", 9222), browser(`${own}-copy`, 9223)])).toEqual({ ok: true, stdout: "" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
